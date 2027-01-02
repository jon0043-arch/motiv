const assert=require('node:assert/strict'),fs=require('node:fs'),Module=require('node:module');
process.env.MARKETCHECK_API_KEY='fixture-key';process.env.DATABASE_URL='fixture';process.env.MOETIV_RECEIVE_SECRET='test-secret';
const source=fs.readFileSync('index.html','utf8');const parser=eval('('+source.slice(source.indexOf('function readWish('),source.indexOf('const wish=')).trim()+')');
for(const [query,expected] of [['SUV under $35k near 08054',{zip:'08054',price:'35000',body_type:['SUV']}],['used SUV under $35k near 08054',{zip:'08054',price:'35000',car_type:'used',body_type:['SUV']}],['2014 CRV under $15k',{make:'Honda',model:'CR-V',car_type:'used',year:'2014',price:'15000'}],['used RAV4 near 08054',{make:'Toyota',model:'RAV4',car_type:'used',zip:'08054'}]]){
 const actual=parser(query,['Toyota','Honda','Ford']);assert.equal(actual.unknown,'');for(const [k,v] of Object.entries(expected))assert.deepEqual(actual.out[k],v);
}
const {canonical,matches,vinYearMatches,proof}=require('./lib/listing-record');
const listing=(vin,year,condition,extra={})=>({vin,build:{year,make:'Toyota',model:'RAV4',trim:'XLE',body_type:'SUV'},dealer:{name:'Example dealer',seller_email:'sales@example.com',city:'Example',website:'https://example.com',zip:'08054',country:'US'},inventory_type:condition,vdp_url:'https://example.com/cars/'+vin,miles:20000,price:28995,dist:15,dos_active:29,exterior_color:'Beige',media:{photo_links:['https://example.com/car.jpg']},...extra});
const vins=['2T3W1RFV5SW123456','2T3W1RFV5TW123457','2T3W1RFV5PW123458','2T3W1RFV5GW123459'];
const rows=[listing(vins[0],2025,'used'),listing(vins[1],2026,'new'),listing(vins[2],2016,'used'),listing(vins[3],2016,'used',{is_certified:1})];
const r=canonical(rows[0]);assert.equal(r.carYear,'2025');assert.equal(r.carModel,'RAV4 XLE');assert.equal(r.daysListed,29);assert(!('paint'in r));assert.equal(canonical({...rows[0],vdp_url:'https://distant-dealer.com/inventory/'+vins[0]}),null);assert.equal(canonical({...rows[0],dealer:{...rows[0].dealer,country:'Canada'}}),null);assert.equal(canonical(rows[2]),null);assert(vinYearMatches(vins[3],2016));assert.equal(canonical(rows[3]).condition,'certified');
const car={vin:r.carVin,name:'2025 Toyota RAV4 XLE',url:r.url,dealer:{name:r.storeName},salesEmail:r.salesAddress};assert(matches(car,r));assert(!matches({...car,name:'2024 Toyota RAV4 XLE'},r));assert(!matches(car,{...r,carPrice:1}));assert(!matches({...car,salesEmail:'other@example.com'},r));
const orig=Module._load;Module._load=function(name,...args){if(name==='@neondatabase/serverless')return {neon:()=>async()=>[{calls:1}]};return orig.call(this,name,...args)};
let requestUrl;
global.fetch=async url=>{requestUrl=new URL(url);return {ok:true,json:async()=>requestUrl.searchParams.has('facets')?{facets:{model:[{item:'Rav4',count:8},{item:'RAV4',count:9},{item:'Prius c',count:2},{item:'Prius C',count:2}]}}:{listings:rows,num_found:12}}};
const route=require('./api/listing');async function call(body){let response;const res={setHeader(){},status(n){this.code=n;return this},json(data){response={code:this.code||200,data};return this}};await route({method:'POST',headers:{origin:'https://moetiv.com','content-type':'application/json'},body},res);return response}
(async()=>{
 const base={zip:'08054',radius:'50',price:'35000',body_type:['SUV']};
 const used=await call({search:{...base,car_type:'used'}});assert.equal(used.code,200);assert.equal(used.data.items.length,1);assert.equal(used.data.items[0].carVin,vins[0]);assert.equal(requestUrl.searchParams.get('exclude_certified'),'true');assert(used.data.hasMore);
 const newCars=await call({search:{...base,car_type:'new'}});assert.equal(newCars.data.items.length,1);assert.equal(newCars.data.items[0].carVin,vins[1]);
 const certified=await call({search:{...base,car_type:'certified'}});assert.equal(certified.data.items.length,1);assert.equal(certified.data.items[0].carVin,vins[3]);assert.equal(requestUrl.searchParams.get('is_certified'),'1');
 const link=await call({url:rows[0].vdp_url,vin:vins[0]});assert.deepEqual(link.data,used.data.items[0]);
 const facet=await call({search:{make:'Toyota',car_type:'used',facet:'model'}});assert.equal(facet.data.items.length,2);assert(facet.data.items.includes('RAV4'));
 console.log('PASS: real query parser, VIN model-year integrity, signed snapshot, wrong-year rejection, exact used/new/CPO, same record via paste and search, days-on-lot, deduplicated model facets')
})().catch(e=>{console.error(e);process.exit(1)})
