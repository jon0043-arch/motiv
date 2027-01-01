const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),crypto=require('node:crypto');
const offers=require('../lib/offers');
const vin='SALRJ4EUXV2530911';
test('quote fields and warnings',()=>{
 assert.equal(offers.validate({otd:-5}),null);
 const q=offers.validate({selling:55000,otd:59000,extras:1700,monthly:850,term:84,down:3000,apr:140,vin,conditional:false,pause:false});
 assert(!('apr' in q));
 const warnings=offers.flags(q,{method:'Finance',term:'60',down:'0',monthly:'700',maxOtd:'58000'},vin);
 assert.equal(warnings.length,6);
 assert(offers.flags(q,{method:'Lease'},'X').includes('Different VIN'));
 assert(!offers.validFile({type:'application/pdf',data:'fake'}))
});
test('signed inbound quote, automatic counter, deduplication, opt out and private upload',async()=>{
 const id='a'.repeat(48),secret=crypto.randomBytes(32);
 const env={VERCEL_ENV:'production',MOETIV_REPLY_DOMAIN:'reply.example',MOETIV_INBOUND_KEY:'mock',RESEND_API_KEY:'mock',MOETIV_RECEIVE_SECRET:'whsec_'+secret.toString('base64')};
 const t={id,owner:'person@example.test',vehicle:'Discovery S',vin,listing:'https://dealer.example/car',recipient:'sales@dealer.example',sent_count:0,run_state:'ready',reads:0};
 let msg={},sends=[],seen=new Set(),q={vin,otd:57000,selling:51000,pause:false,conditional:false},compared=false;
 const sql=async(strings,...v)=>{
 const x=strings.join('?');
 if(x.includes('select email from moe_sessions'))return [{email:t.owner}];
 if(x.includes('insert into moe_limits'))return [{}];
 if(x.includes('set plan=?::jsonb')){t.plan=JSON.parse(v[0]);t.run_state='active';return [t]}
 if(x.includes('set sent_count')){if(t.run_state!=='active'||t.sent_count>=10)return [];t.sent_count++;return [t]}
 if(x.includes('insert into moe_messages')){if(seen.has(v[0]))return [];seen.add(v[0]);return [{}]}
 if(x.includes('select * from moe_threads where'))return [t];
 if(x.includes('set reads=')){if(t.reads>=3)return [];t.reads++;return [{}]}
 if(x.includes('set quote='))t.quote=JSON.parse(v[0]);
 if(x.includes('select dealer,quote')){assert(x.includes("quote->>'source' in ('Dealer email','Dealer worksheet')"));compared=true;return [{dealer:'Other',quote:{otd:53000,selling:48000,flags:[],pause:false,conditional:false}}]}
 if(x.includes('jsonb_set')){t.plan.assigned=v[0];return [t]}
 if(x.includes("set run_state='review needed'"))t.run_state='review needed';
 return []
 };
 sql.transaction=async jobs=>Promise.all(jobs);
 const fake=async(url,opts)=>{
 if(url.includes('emails/receiving/'))return {ok:true,json:async()=>msg};
 if(url.includes('ai-gateway'))return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(q)}}]})};
 assert.equal(url,'https://api.resend.com/emails');sends.push(JSON.parse(opts.body));return {ok:true,json:async()=>({id:'out'+sends.length})}
 };
 const mod={},mockOffers={};
 new Function('module','fetch','process',fs.readFileSync(require.resolve('../lib/offers.js'),'utf8'))(mockOffers,fake,{env});
 new Function('module','require','fetch','process',fs.readFileSync(require.resolve('../api/account.js'),'utf8'))(mod,k=>k==='@neondatabase/serverless'?{neon:()=>sql}:k==='../lib/offers'?mockOffers.exports:require(k),fake,{env});
 async function post(body,inbound=false){
 const headers={'content-type':'application/json',origin:'https://moetiv.com','x-vercel-oidc-token':'test'};
 if(inbound){const ts=Math.floor(Date.now()/1000);Object.assign(headers,{'svix-id':'evt','svix-timestamp':String(ts),'svix-signature':'v1,'+crypto.createHmac('sha256',secret).update('evt.'+ts+'.'+JSON.stringify(body)).digest('base64')})}
 const res={setHeader(){},status(code){this.code=code;return this},json(o){return {...o,code:this.code||200}}};
 return mod.exports({headers,method:'POST',body,query:inbound?{receive:'1'}:{}},res)
 }
 const plan={method:'Cash',term:'',down:'',monthly:'',zip:'08054',analyze:true,group:crypto.randomUUID(),maxOtd:'58001'};
 assert.equal((await post({action:'start',id,plan,confirm:false})).code,400);
 assert.equal((await post({action:'start',id,plan,confirm:true})).code,200);
 assert.equal(sends.length,1);assert(!sends[0].text.includes('58001'));
 msg={text:'Selling price $51000 OTD $57000',to:[sends[0].reply_to],from:'Amy <amy@dealer.example>'};
 const event=()=>({type:'email.received',data:{to:msg.to,email_id:crypto.randomUUID()}});
 const one=event();await post(one,true);await post(one,true);
 assert.equal(sends.length,2);assert(compared);assert.match(sends[1].text,/lower written/);assert.equal(sends[1].to[0],'amy@dealer.example');
 msg.text='Please stop emailing';await post(event(),true);assert.equal(t.run_state,'review needed');
 const upload={action:'worksheet',id,confirm:true,file:{type:'application/pdf',data:Buffer.from('%PDF-1.7 mock').toString('base64')}};
 for(let i=0;i<3;i++)assert.equal((await post(upload)).quote.source,'Buyer upload');
 assert.equal((await post(upload)).code,429);assert.equal(sends.length,2)
});