// Synthetic demonstration. An adapter supplies every read and write.
function fields(s) {
  for (const key of ['id','product_id','email','currency','created_at']) {
    if (typeof s[key] !== 'string' || !s[key].trim()) throw Error('Missing ' + key)
  }
  if (!Number.isSafeInteger(s.price) || s.price < 0) throw Error('Invalid price')
  if (!/^[a-z]{3}$/i.test(s.currency)) throw Error('Invalid currency')
  if (!/(?:Z|[+-]\d\d:\d\d)$/.test(s.created_at) || !Number.isFinite(Date.parse(s.created_at)))
    throw Error('Invalid timestamp')
  // The listed currency is not a unit for the canonical price. A buyer total
  // can include other components, so never manufacture one from price.
  const buyer = s.buyer_presentment
  if (buyer != null) {
    if (typeof buyer.currency !== 'string' || !/^[a-z]{3}$/i.test(buyer.currency))
      throw Error('Invalid buyer currency')
    for (const key of ['total_cents','refunded_cents']) {
      if (!Number.isSafeInteger(buyer[key]) || buyer[key] < 0)
        throw Error('Invalid buyer ' + key)
    }
  }
  for (const key of ['refunded','partially_refunded','chargedback','disputed','dispute_won','can_contact']) {
    if (s[key] != null && typeof s[key] !== 'boolean') throw Error('Invalid flag ' + key)
  }
  // Copy source values. Do not derive payout, tax, consent, or an exchange rate.
  return {
    'Sale ID':s.id, 'Product ID':s.product_id, 'Email':s.email,
    'Sold UTC':new Date(s.created_at).toISOString(),
    'Price (USD cents)':s.price, 'Listed currency':s.currency.toUpperCase(),
    'Buyer currency':buyer?.currency.toUpperCase() ?? null,
    'Buyer total (minor)':buyer?.total_cents ?? null,
    'Buyer refunded (minor)':buyer?.refunded_cents ?? null,
    'Full refund':s.refunded === true, 'Dispute won':s.dispute_won === true,
    'Can contact':s.can_contact === true, 'Partial refund':s.partially_refunded === true,
    'Chargeback':s.chargedback === true, 'Disputed':s.disputed === true
  }
}

export const target = '/v0/appSynthetic/tblSales'
export async function sync(request) {
  const source = new Map(), seen = new Set()
  let page = ''
  do {
    if (seen.has(page)) throw Error('Repeated page key')
    seen.add(page)
    const data = await request('/v2/sales' + (page ? '?page_key='+encodeURIComponent(page) : ''))
    if (data.success !== true || !Array.isArray(data.sales)) throw Error('Incomplete source')
    for (const sale of data.sales) {
      const row = fields(sale)
      if (source.has(sale.id) && JSON.stringify(source.get(sale.id)) !== JSON.stringify(row))
        throw Error('Source changed during scan')
      source.set(sale.id,row)
    }
    page = data.next_page_key ?? ''
    if (typeof page !== 'string' || (!page && data.next_page_url)) throw Error('Missing page key')
  } while (page)

  async function readBack() {
    const rows = new Map(), offsets = new Set()
    let offset = ''
    do {
      if (offsets.has(offset)) throw Error('Repeated offset')
      offsets.add(offset)
      const data = await request(target + (offset ? '?offset='+encodeURIComponent(offset) : ''))
      if (!Array.isArray(data.records)) throw Error('Incomplete target')
      for (const r of data.records) {
        const id = r.fields['Sale ID']
        if (typeof id!=='string' || !id.trim() || rows.has(id)) throw Error('Missing or duplicate target key')
        rows.set(id, r.fields)
      }
      offset = data.offset ?? ''
      if (typeof offset !== 'string') throw Error('Invalid offset')
    } while (offset)
    return rows
  }
  // Empty fields and unchecked boxes can be omitted. Do not equate a
  // missing numeric value to a reported zero. Ignore operator-owned fields.
  function equal(row, other) {
    return !!other && Object.keys(row).every(k => row[k] ===
      (other[k] === undefined ? (typeof row[k] === 'boolean' ? false : null) : other[k]))
  }
  const prior = await readBack()
  const changed = [...source.values()].filter(r => !equal(r,prior.get(r['Sale ID'])))
  for (let i=0; i<changed.length; i+=10) {
    await request(target, {performUpsert:{fieldsToMergeOn:['Sale ID']},
      records:changed.slice(i,i+10).map(fields => ({fields}))})
  }
  const stored = await readBack()
  for (const [id,row] of source) if (!equal(row,stored.get(id))) {
    const wrongField = Object.keys(row).find(key=>!equal({[key]:row[key]},stored.get(id)))
    throw Error('Read-back mismatch: ' + wrongField)
  }
  return {verified:source.size, writes:changed.length, targetOnly:[...stored.keys()].filter(k=>!source.has(k)).length}
}
