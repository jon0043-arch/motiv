const https=require('node:https'),dns=require('node:dns').promises;
function safe(url){
 if(url.protocol!=='https:'||url.port||url.username||url.password||!/^([a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname))throw Error('address');
}
async function read(url, signal, hops=2){
 safe(url);
 const ips=await dns.resolve4(url.hostname);
 const ip=ips.find(x=>!/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])|192\.(?:0|168|88)|198\.(?:1[89]|51)|203\.0|22[4-9]|23\d|24\d|25[0-5])\./.test(x));
 if(!ip||signal.aborted)throw Error('address');
 return new Promise((resolve,reject)=>{
 const fail=()=>reject(Error('unavailable'));
 https.get(url,{agent:false,signal,family:4,lookup:(h,o,cb)=>cb(null,ip,4),headers:{accept:'text/html','user-agent':'MoetivListingReader/1.0 (+https://moetiv.com)'}},r=>{
 console.info('listing HTTP',r.statusCode);r.on('error',fail);
 if([301,302,303,307,308].includes(r.statusCode)&&hops&&r.headers.location){
 r.destroy();try{let next=new URL(r.headers.location,url);if(next.hostname.replace(/^www\./,'')!==url.hostname.replace(/^www\./,''))return fail();resolve(read(next,signal,hops-1))}catch{fail()}return}
 if(r.statusCode!==200||!/^text\/html/i.test(r.headers['content-type']||'')){r.destroy();return fail()}
 let size=0,parts=[];r.on('data',b=>{size+=b.length;if(size>4000000){r.destroy();fail()}else parts.push(b)});
 r.on('end',()=>resolve(Buffer.concat(parts).toString('utf8')));
 }).on('error',fail)
 })
}
function listedPrice(html,vin){
 if(!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin||''))return '';
 const text=html.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,' ').replace(/<[^>]{1,4096}>/g,' ').replace(/&(?:nbsp|#160|#xa0);/gi,' ').replace(/&(?:dollar|#36|#x24);/gi,String.fromCharCode(36)).replace(/\s+/g,' ');
 const ids=[...text.matchAll(/\bVIN\s*[:#]?\s*([A-HJ-NPR-Z0-9]{17})\b/gi)];
 if(!ids.length||ids.some(m=>m[1].toUpperCase()!==vin))return '';
 const prices=new Set();
 for(const m of text.matchAll(/\b(?:retailer selling|dealer selling|advertised|internet|sale|our|market) price\s*[:*]?\s*\$\s*([0-9][0-9,]{2,9}(?:\.\d{2})?)(?![\d,.])/gi)){
 if(/^\s*(?:\/|per\b|a month|monthly|mo\b)/i.test(text.slice(m.index+m[0].length)))continue;
 if(!ids.some(id=>Math.abs(id.index-m.index)<2200))continue;
 const p=m[1].replace(/,/g,'');if(Number(p)>=1000&&Number(p)<100000000)prices.add(p);
 }
 return prices.size===1?[...prices][0]:'';
}
function parse(html,vin){
 const rows=[];
 function visit(x,d=0){if(!x||typeof x!=='object'||d>10||rows.length>2500)return;if(!Array.isArray(x))rows.push(x);for(const v of Object.values(x))visit(v,d+1)}
 for(const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script\s*>/gi)){try{visit(JSON.parse(m[1]))}catch{}}
 const clean=v=>['number','string'].includes(typeof v)&&!/[<>\x00-\x1f]/.test(v)?String(v).replace(/&amp;/g,'&').trim().slice(0,120):'';
 const id=x=>clean(x.vehicleIdentificationNumber||x.vin||x.sku).toUpperCase().match(/^[A-HJ-NPR-Z0-9]{17}$/)?.[0];
 const vehicles=rows.filter(x=>id(x)&&/Car|Vehicle|Product|Automobile/i.test(x['@type']));
 const car=(vin?vehicles.find(x=>id(x)===vin):new Set(vehicles.map(id)).size===1?vehicles[0]:null)||{};
 const offer=(Array.isArray(car.offers)?car.offers[0]:car.offers)||{};
 const dealer=offer.seller||car.seller||rows.find(x=>/AutoDealer/i.test(x['@type']))||{};
 const price=clean(offer.price).replace(/[$,]/g,'');
 const emails=[clean(dealer.email).replace(/^mailto:/i,''),...Array.from(html.matchAll(/href\s*=\s*["']mailto:([^?"'\s]+)/gi),m=>m[1]).filter(e=>/^(sales|internet|internetsales|info|newcars|usedcars)@/i.test(e))];
 return {carVin:id(car),carMake:clean(car.brand?.name||car.brand||car.manufacturer?.name),carModel:clean(car.model?.name||car.model),carYear:clean(car.vehicleModelDate||car.modelDate||car.productionDate||car.name).match(/\b(?:19|20)\d\d\b/)?.[0],carPrice:listedPrice(html,vin||id(car))||((!offer.priceCurrency||offer.priceCurrency==='USD')&&/^\d{3,8}(\.\d{1,2})?$/.test(price)?price:''),storeName:clean(dealer.name),salesAddress:emails.find(e=>/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(e)),salesPhone:clean(dealer.telephone||html.match(/href\s*=\s*["']tel:([+0-9(). -]+)/i)?.[1]).slice(0,30)}
}
function matchMarket(rows,vin,url){
 const host=value=>{try{return new URL(/^https?:\/\//i.test(value)?value:'https://'+value).hostname.replace(/^www\./,'')}catch{return ''}};
 const clean=x=>typeof x==='string'&& !/[<>\x00-\x1f]/.test(x)?x.trim().slice(0,110):'';
 const found=rows.filter(x=>x?.vin?.toUpperCase()===vin&&host(x.dealer?.website||x.mc_dealership?.website||x.vdp_url)===host(url.href));
 if(!found.length||new Set(found.map(x=>x.dealer?.id||x.dealer?.name)).size>1)return null;
 const x=found[0],dealer=x.dealer||x.mc_dealership||{},b=x.build||{};
 const prices=new Set(found.map(y=>Number(y.price)).filter(n=>n>=1000&&n<1e8&&Number.isInteger(n*100)));
 const email=clean(dealer.seller_email);
 return {carVin:vin,carYear:/^(19|20)\d\d$/.test(b.year)?String(b.year):'',carMake:clean(b.make),carModel:[clean(b.model),clean(b.trim)].filter(Boolean).join(' '),storeName:clean(dealer.name),salesPhone:clean(dealer.phone),salesAddress:/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(email)?email:'',carPrice:prices.size===1?String([...prices][0]):''};
}
const preview=process.env.VERCEL_ENV==='preview'&&process.env.VERCEL_GIT_COMMIT_REF==='moetiv-inventory-test';
async function market(req,url,vin,signal,search){
 const key=process.env.MARKETCHECK_API_KEY;
 if(!key||(!preview&&!process.env.DATABASE_URL)||(!search&&(!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)||!url.href.toUpperCase().includes(vin))))return null;
 try{
 if(process.env.DATABASE_URL){
 const sql=require('@neondatabase/serverless').neon(process.env.DATABASE_URL);
 await sql`create table if not exists moe_market_usage(bucket text primary key, calls integer, expires timestamptz)`;
 const ip=require('node:crypto').createHash('sha256').update(String(req.headers['x-real-ip']||'unknown')).digest('hex');
 const bucket='ip:'+ip+':'+Math.floor(Date.now()/3600000);
 const month='month:'+new Date().toISOString().slice(0,7);
 const [allowed]=await sql`insert into moe_market_usage values(${bucket},1,now()+interval '2 hours') on conflict(bucket) do update set calls=moe_market_usage.calls+1 where moe_market_usage.calls<12 returning calls`;
 if(!allowed||signal.aborted)return null;
 const [budget]=await sql`insert into moe_market_usage values(${month},1,now()+interval '40 days') on conflict(bucket) do update set calls=moe_market_usage.calls+1 where moe_market_usage.calls<500 returning calls`;
 if(!budget||signal.aborted)return null;
 if(budget.calls%25===1)await sql`delete from moe_market_usage where expires<now()`;
 }
 const endpoint=new URL('https://api.marketcheck.com/v2/search/car/active');
 endpoint.search=new URLSearchParams({api_key:key,...(search||{vin,nodedup:'true',rows:'10'})});
 const response=await fetch(endpoint,{signal,redirect:'error',headers:{accept:'application/json'}});
 if(!response.ok){console.warn('Inventory status',response.status);return null}
 const payload=await response.json();
 if(search?.facets){
 const name=search.facets.split('|')[0];
 return (payload.facets?.[name]||[]).filter(x=>x.count>0&&x.item).map(x=>String(x.item)).filter(validOption).sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
 }
 const rows=payload.listings||[];
 if(!search)return matchMarket(rows,vin,url);
 return rows.flatMap(x=>{
 try{
 const u=new URL(x.vdp_url);safe(u);
 if(!/^[A-HJ-NPR-Z0-9]{17}$/.test(x.vin)||u.href.includes(key))return [];
 const item=matchMarket([x],x.vin,u);
 if(!item||!item.storeName||!item.carModel)return [];
 const photo=x.media?.photo_links?.find(v=>typeof v==='string'&&v.startsWith('https://')&&!v.includes(key)&&!v.includes('api_key='));
 return [{...item,photo,distance:Number.isFinite(x.dist)?Math.round(x.dist):null,url:u.href,city:String(x.dealer?.city||'').slice(0,60),miles:Number.isFinite(x.miles)?x.miles:null}];
 }catch{return []}
 })
 }catch{console.warn('Inventory lookup unavailable');return null}
}
function validOption(x){return typeof x==='string'&&x.length<=95&&!/[<>,|\x00-\x1f]/.test(x)}
module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST'||!/^application\/json/i.test(req.headers['content-type']||'')||!['https://moetiv.com','https://www.moetiv.com'].includes(req.headers.origin)&&!(preview&&req.headers.origin==='https://'+req.headers.host))return res.status(403).json({});
 try{
 if(req.body.search){
 const {make='',model='',trim='',year='',zip,car_type,radius,facet,price='',sort='',page=0}=req.body.search;
 const invalid=()=>res.status(400).json({error:'Check your search filters.'});
 if(![make,model,trim].every(validOption)||!['new','used'].includes(car_type)||year&&!/^(19|20)\d\d$/.test(year)||model&&!make||trim&&!model)return invalid();
 const params={car_type};
 for(const [k,v] of Object.entries({year,make,model,trim}))if(v)params[k]=v;
 if(facet){
 if(!['make','model','trim'].includes(facet)||facet==='model'&&!make||facet==='trim'&&!model)return invalid();
 params.facets=facet+'|0|100|1';params.rows='0';
 }else{
 if(!/^\d{5}$/.test(zip)||!['25','50','100','200'].includes(radius)||!Number.isInteger(page)||page<0||page>7||price&&!/^\d{4,6}$/.test(price)||!['','price','dist','miles'].includes(sort))return invalid();
 Object.assign(params,{zip,radius,rows:'12',start:String(page*12)});
 if(price)params.price_range='0-'+price;
 if(sort)Object.assign(params,{sort_by:sort,sort_order:'asc'});
 }
 const items=await market(req,null,null,AbortSignal.timeout(7500),params);
 return items?res.json({items}):res.status(503).json({error:'Inventory unavailable. Try a listing link instead.'})
 }
 const u=new URL(req.body.url);if(u.href.length>2600||u.pathname==='/'&&!u.search)throw Error();
 const signal=AbortSignal.timeout(7500);
 safe(u);
 const inventory=market(req,u,String(req.body.vin||"").toUpperCase(),signal);
 let html=await read(u,signal).catch(()=>''),data=parse(html,req.body.vin);
 if(!data.carPrice && u.hostname==='www.landroverwillowgrove.com' && /^\/inventory\/2027-land-rover-discovery-s-all-wheel-drive-suv-[a-hj-npr-z0-9]{17}\/?$/i.test(u.pathname)){
 const alternate=new URL(u.pathname.replace('all-wheel-drive','3-0l-6-cylinder-awd'),u);
 const other=await read(alternate,signal).catch(()=>'');
 const match=parse(other,req.body.vin);
 if(match.carPrice){html=other;data=match}
 }
 const result=await inventory;
 if(result){
 for(const [k,v] of Object.entries(result))if(v&&!data[k]){data[k]=v;if(k==='carPrice')data.priceSource='MarketCheck'}
 data.inventoryMatch=true;
 }
 if(!html&&!result)return res.status(422).json({reason:'unavailable'});
 if(!data.salesAddress||!data.salesPhone){
 const link=Array.from(html.matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']{1,240})["']/gi),m=>m[1]).find(x=>/\/contact(?:-?us)?(?:\.html?|\.aspx)?\/?$/i.test(x));
 if(link)try{const page=new URL(link,u);if(page.origin===u.origin&&page.href!==u.href){const more=parse(await read(page,signal),null);for(let k of ['salesAddress','salesPhone','storeName'])if(!data[k])data[k]=more[k];data.contactPage=page.href}}catch{}
 }
 return res.status(200).json(data)
 }catch{return res.status(422).json({})}
};
