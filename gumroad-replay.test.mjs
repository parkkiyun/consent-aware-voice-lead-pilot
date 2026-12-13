// Demo only. Run: node --test gumroad-replay.test.mjs (Node 22+, no packages).
// All HTTP traffic stays on 127.0.0.1. No tokens, live bases or customer data.
import test from 'node:test'
import assert from 'node:assert/strict'
import {createServer} from 'node:http'
import {once} from 'node:events'

import {sync, target} from './gumroad-sales.js'

async function lab(t) {
  const sales = Array.from({length:103}, (_,i)=>({
    id:'demo-'+i, email:'buyer'+(i%17)+'@example.invalid', product_id:'sku-'+(i%7),
    created_at:'2026-12-10T17:33:00+09:00', price: i===0 ? 0 : 1000+i,
    currency:'usd',can_contact:i%2===0, license_key:'do-not-copy'
  }))
  const rows = new Map()
  const box = {sales,rows,batches:[],dropAck:false,corrupt:false,loop:false,failPage:false,duplicate:false}
  const server = createServer(async (req,res) => {
    const url = new URL(req.url,'http://127.0.0.1')
    const send = obj=>res.end(JSON.stringify(obj))
    if (url.pathname === '/v2/sales' && req.method==='GET') {
      if (!url.searchParams.has('page_key') || box.loop)
        return send({success:true,sales:sales.slice(0,100),next_page_key:'cursor/+='})
      if (url.searchParams.get('page_key') !== 'cursor/+=' || box.failPage) {
        res.writeHead(503)
        return send({success:false})
      }
      return send({success:true,sales:sales.slice(99)}) // intentionally repeated boundary
    }
    if (url.pathname===target && req.method==='GET') {
      const start=Number(url.searchParams.get('offset')||0)
      const all=[...rows.values()]
      if (box.duplicate && all.length) all.push(all[0])
      const records=all.slice(start,start+50).map(fields=>({fields:Object.fromEntries(
        Object.entries(fields).filter(([,v])=>v!==false && v!==null))}))
      return send({records,offset:all.length>start+50 ? String(start+50) : undefined})
    }
    if (url.pathname===target && req.method==='PATCH') {
      let body=''
      for await (const chunk of req) body+=chunk
      const {performUpsert,records}=JSON.parse(body)
      if (performUpsert?.fieldsToMergeOn?.join()!=='Sale ID' || !records?.length || records.length>10) {
        res.writeHead(422)
        return send({error:'invalid upsert'})
      }
      box.batches.push(records.length)
      for (const {fields:r} of records) {
        const id=r['Sale ID']
        rows.set(id,{...rows.get(id),...r})
      }
      if (box.corrupt) rows.get('demo-0')['Price (USD cents)']=123
      if (box.dropAck) {box.dropAck=false;res.destroy();return}
      return send({records})
    }
    res.writeHead(404)
    send({})
  })
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const base='http://127.0.0.1:'+server.address().port
  box.run=()=>sync(async(path,body)=>{
    const response=await fetch(base+path,{method:body?'PATCH':'GET',redirect:'error',
      headers:{'Content-Type':'application/json'},body:body?JSON.stringify(body):undefined})
    if (!response.ok) throw Error('HTTP '+response.status)
    return response.json()
  })
  return box
}

test('103 unique sales on two overlapping pages. Second run writes zero rows',async t=>{
  const b=await lab(t)
  assert.deepEqual(await b.run(),{verified:103,writes:103,targetOnly:0})
  assert.deepEqual(b.batches,[...Array(10).fill(10),3])
  assert.equal(b.rows.size,103)
  assert.equal(b.rows.get('demo-0')['Price (USD cents)'],0)
  assert.equal(b.rows.get('demo-0')['Sold UTC'],'2026-12-10T08:33:00.000Z')
  assert.ok(!('license_key' in b.rows.get('demo-0')))
  assert.equal((await b.run()).writes,0)
  assert.equal(b.batches.length,11)
})
test('server commits ten rows then loses response. Restart safely writes 93',async t=>{
  const b=await lab(t)
  b.dropAck=true
  await assert.rejects(b.run(),/fetch failed/)
  assert.equal(b.rows.size,10)
  assert.deepEqual(await b.run(),{verified:103,writes:93,targetOnly:0})
  assert.equal(b.rows.size,103)
})
test('one refund and opt-out update preserves the merchant note and unrelated row',async t=>{
  const b=await lab(t)
  await b.run()
  b.rows.get('demo-2').Note='keep'
  b.rows.set('older',{'Sale ID':'older'})
  Object.assign(b.sales[2],{partially_refunded:true,can_contact:false})
  assert.deepEqual(await b.run(),{verified:103,writes:1,targetOnly:1})
  const row=b.rows.get('demo-2')
  assert.equal(row.Note,'keep')
  assert.equal(row['Partial refund'],true)
  assert.equal(row['Can contact'],false)
})
test('a successful HTTP response with wrong stored data fails verification',async t=>{
  const b=await lab(t)
  b.corrupt=true
  await assert.rejects(b.run(),/Read-back mismatch/)
})
test('broken second page, cycling cursor and blank sale ID stop before any writes',async t=>{
  const b=await lab(t)
  b.failPage=true
  await assert.rejects(b.run(),/HTTP 503/)
  b.failPage=false
  b.loop=true
  await assert.rejects(b.run(),/Repeated page key/)
  b.loop=false
  b.sales.at(-1).id=''
  await assert.rejects(b.run(),/Missing id/)
  assert.equal(b.rows.size,0)
})
test('pre-existing ambiguous target is reported before changing rows',async t=>{
  const b=await lab(t)
  b.rows.set('demo-1',{'Sale ID':'demo-1'})
  b.duplicate=true
  await assert.rejects(b.run(),/duplicate target key/)
  assert.equal(b.batches.length,0)
})

test('CAD total and refund, listed currency and USD price remain separate',async t=>{
  const b=await lab(t)
  const sale=b.sales[1]
  sale.price=1000
  sale.buyer_presentment={currency:'cad',price_cents:1401,total_cents:1856,refunded_cents:0}
  await b.run()
  const row=b.rows.get(sale.id)
  assert.equal(row['Listed currency'],'USD')
  assert.equal(row['Price (USD cents)'],1000)
  assert.equal(row['Buyer currency'],'CAD')
  assert.equal(row['Buyer total (minor)'],1856)
  assert.equal(row['Buyer refunded (minor)'],0)
  assert.equal((await b.run()).writes,0)
  sale.buyer_presentment.refunded_cents=1856
  sale.refunded=true
  assert.equal((await b.run()).writes,1)
  assert.equal(b.rows.get(sale.id)['Full refund'],true)
  assert.equal(b.rows.get(sale.id)['Buyer refunded (minor)'],1856)
  assert.equal(b.rows.get(sale.id)['Price (USD cents)'],1000)
})

test('JPY stays in whole units and a missing buyer breakdown stays blank',async t=>{
  const b=await lab(t)
  b.sales[2].buyer_presentment={currency:'jpy',total_cents:1500,refunded_cents:75}
  b.sales[3].currency='eur'
  await b.run()
  assert.equal(b.rows.get('demo-2')['Buyer total (minor)'],1500)
  assert.equal(b.rows.get('demo-2')['Buyer refunded (minor)'],75)
  assert.equal(b.rows.get('demo-3')['Listed currency'],'EUR')
  assert.equal(b.rows.get('demo-3')['Buyer total (minor)'],null)
  delete b.sales[2].buyer_presentment
  assert.equal((await b.run()).writes,1)
  for (const k of ['Buyer currency','Buyer total (minor)','Buyer refunded (minor)'])
    assert.equal(b.rows.get('demo-2')[k],null)
  assert.equal((await b.run()).writes,0)
})

test('missing buyer totals and string flags stop the complete scan before writes',async t=>{
  const b=await lab(t)
  const last=b.sales.at(-1)
  last.buyer_presentment={currency:'cad',refunded_cents:0}
  await assert.rejects(b.run(),/Invalid buyer total_cents/)
  delete last.buyer_presentment
  last.refunded='false'
  await assert.rejects(b.run(),/Invalid flag refunded/)
  assert.equal(b.batches.length,0)
})

test('a full refund or a won dispute changes an existing sale without a new email key',async t=>{
  const b=await lab(t)
  b.sales[0].disputed=true
  await b.run()
  b.sales[0].dispute_won=true
  b.sales[17].refunded=true
  assert.equal(b.sales[0].email,b.sales[17].email)
  assert.equal((await b.run()).writes,2)
  assert.equal(b.rows.get('demo-0')['Dispute won'],true)
  assert.equal(b.rows.get('demo-17')['Full refund'],true)
  assert.equal((await b.run()).writes,0)
})


test('conflicting versions of the same sale stop the import before a write',async t=>{
  const b=await lab(t)
  b.sales.push({...b.sales[1], price:4212})
  await assert.rejects(b.run(),/Source changed during scan/)
  assert.equal(b.batches.length,0)
})

test('a lost reply followed by recovery and replay leaves 103 rows in 11 batches',async t=>{
  const b=await lab(t)
  b.dropAck=true
  await assert.rejects(b.run(),/fetch failed/)
  assert.equal(b.rows.size,10)
  assert.equal((await b.run()).writes,93)
  assert.deepEqual(await b.run(),{verified:103,writes:0,targetOnly:0})
  assert.equal(b.batches.length,11)
  assert.equal(b.rows.size,103)
})
