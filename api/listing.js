const {canonical,vinYearMatches,proof,host}=require('../lib/listing-record');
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
 const img=Array.isArray(car.image)?car.image[0]:car.image;const imgUrl=clean(img?.url||img);const rawCondition=clean(car.itemCondition||offer.itemCondition).toLowerCase();
 return {photo:imgUrl.startsWith('https://')?imgUrl:'',miles:Number.isFinite(+car.mileageFromOdometer?.value)?+car.mileageFromOdometer.value:null,condition:rawCondition.endsWith('newcondition')?'new':rawCondition.endsWith('usedcondition')?'used':'',carVin:id(car),carMake:clean(car.brand?.name||car.brand||car.manufacturer?.name),carModel:clean(car.model?.name||car.model),carYear:clean(car.vehicleModelDate||car.modelDate||car.productionDate||car.name).match(/\b(?:19|20)\d\d\b/)?.[0],carPrice:listedPrice(html,vin||id(car))||((!offer.priceCurrency||offer.priceCurrency==='USD')&&/^\d{3,8}(\.\d{1,2})?$/.test(price)?price:''),storeName:clean(dealer.name),salesAddress:emails.find(e=>/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(e)),salesPhone:clean(dealer.telephone||html.match(/href\s*=\s*["']tel:([+0-9(). -]+)/i)?.[1]).slice(0,30)}
}
function matchMarket(rows,vin,url){
 const found=rows.map(canonical).filter(x=>x&&x.carVin===vin&&host(x.url)===host(url.href));
 if(!found.length||new Set(found.map(x=>x.storeName)).size>1)return null;
 return found[0];
}
async function market(req,url,vin,signal,search){
 const key=process.env.MARKETCHECK_API_KEY;
 if(!key||!process.env.DATABASE_URL||(!search&&(!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin))))return null;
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
 endpoint.search=new URLSearchParams({api_key:key,append_api_key:'false',...(search||{vin,nodedup:'true',rows:'10'})});
 const response=await fetch(endpoint,{signal,redirect:'error',headers:{accept:'application/json'}});
 if(!response.ok){console.warn('Inventory status',response.status);return null}
 const payload=await response.json();
 if(search?.facets){
 const name=search.facets.split('|')[0];
 const unique=new Map();for(const x of payload.facets?.[name]||[]){const v=String(x.item||'');if(x.count>0&&v&&validOption(v)){const k=v.toLowerCase().replace(/[^a-z0-9]/g,'');if(!unique.has(k)||v===v.toUpperCase())unique.set(k,v)}}return [...unique.values()].sort((a,b)=>a.localeCompare(b,'en',{numeric:true}));
 }
 const rows=payload.listings||[];
 if(!search)return matchMarket(rows,vin,url);
 const items=[],seen=new Set();
 const norm=v=>String(v||'').toLowerCase().replace(/[^a-z0-9]/g,'');
 const within=(v,range)=>{if(!range)return true;const [lo,hi]=range.split('-').map(Number);return v!=null&&Number(v)>=lo&&Number(v)<=hi};
 for(const x of rows){
 const item=canonical(x);if(!item||item.url.includes(key)||item.photo.includes(key))continue;
 if(search.radius&&(!item.dealerWebsite||item.distance==null||item.distance>+search.radius+1))continue;
 const wanted=search.is_certified?'certified':search.car_type||'any';
 if(wanted!=='any'&&item.condition!==wanted)continue;
 if(search.make&&norm(search.make)!==norm(item.carMake)||search.model&&norm(search.model)!==norm(item.modelBase)||search.trim&&norm(search.trim)!==norm(item.trim)||search.year&&Number(search.year)!==Number(item.carYear))continue;
 if(!within(item.carPrice,search.price_range)||!within(item.miles,search.miles_range)||!within(item.carYear,search.year_range))continue;
 if(search.body_type&&item.bodyType&&!search.body_type.split(',').some(v=>norm(v)===norm(item.bodyType)))continue;
 const id=item.carVin+'-'+host(item.url);if(seen.has(id))continue;seen.add(id);items.push(item);
 }
 return {items,hasMore:Number.isFinite(+payload.num_found)?+payload.num_found>+(search.start||0)+rows.length:rows.length>=+(search.rows||12)};

 }catch{console.warn('Inventory lookup unavailable');return null}
}
function validOption(x){return typeof x==='string'&&x.length<=95&&!/[<>,|\x00-\x1f]/.test(x)}

function staff(html,source){
 const found=[];
 const txt=s=>String(s||'').replace(/<[^>]{1,500}>/g,' ').replace(/&nbsp;|&#160;/gi,' ').replace(/&#64;|&commat;/gi,'@').replace(/&amp;/g,'&').replace(/\s+/g,' ').trim();
 function add(name,role,email){
 name=txt(name);role=txt(role);email=txt(email).replace(/^mailto:/i,'').toLowerCase();
 if(!/^[\p{L}.'’\-]+(?: [\p{L}.'’\-]+){1,4}$/u.test(name)||/\b(sales|team|staff|contact|manager|department|meet|email|service|find|us|cashier|hours|directions|about|career)\b/i.test(name))return;
 if(role.length>72||!/\b(sales(person|man|woman)?|client advisor|product specialist|brand specialist|motoring advisor)\b/i.test(role)||/\b(service|parts|after.?sales|finance|rental|marketing|cashier|reception)\b/i.test(role))return;
 if(!/^[a-z0-9._+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(email)||/^(sales|info|internet|contact|service|parts|support|newcars|usedcars|internetsales|noreply)@/i.test(email)||email.split('@')[1]!==source.hostname.replace(/^www\./,''))email='';
 found.push({name,role,email,source:source.href});
 }
 for(const m of html.matchAll(/<script\b[^>]*application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)){
 try{JSON.parse(m[1],(k,v)=>{if(v?.['@type']==='Person')add(v.name,v.jobTitle,v.email);return v})}catch{}
 }
 const clean=html.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ');
 const flat=clean.replace(/<(h[2-6]|strong)\b([^>]{0,500})>([\s\S]{1,250}?)<\/\1>/gi,(_,tag,attrs,content)=>'<'+tag+attrs+'>'+txt(content)+'</'+tag+'>');
 const headings=[...flat.matchAll(/<(h[2-6]|strong|div|span|p)\b([^>]{0,500})>([^<>]{2,100})<\/\1>/gi)].filter(m=>!/(sales|advisor|specialist|manager|service|parts|finance)/i.test(m[3])&&(/^h|strong/.test(m[1])||/name/i.test(m[2])));
 for(let i=0;i<headings.length;i++){
 const h=headings[i],block=flat.slice(h.index+h[0].length,Math.min(headings[i+1]?.index??Infinity,h.index+3800));
 const emails=new Set([...txt(block.replace(/mailto:/gi,' ')).matchAll(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi)].map(m=>m[0].toLowerCase()));
 for(const m of block.matchAll(/mailto:([\w.+-]+@[\w.-]+\.[a-z]{2,})/gi))emails.add(m[1].toLowerCase());
 if(emails.size>1||/<\/(article|li)>[\s\S]*?mailto:/i.test(block))emails.clear();
 const role=[...block.matchAll(/>([^<>]{3,76})</g)].map(m=>txt(m[1])).find(t=>/sales|advisor|specialist/i.test(t));
 add(h[3],role,[...emails][0]);
 }
 return found
}
async function directory(u,reader=read){
 safe(u);
 const root=new URL('/',u),signal=AbortSignal.timeout(6500);
 const get=async url=>{try{return await reader(url,AbortSignal.any([signal,AbortSignal.timeout(3000)]))}catch{return ''}};
 const html=await get(root),links=new Set();
 for(const m of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*["']([^"']{1,240})["']/gi)){
 try{const p=new URL(m[1],root);if(p.origin===root.origin&&!p.username&&!p.password&&/\/(?:[a-z-]*staff[a-z-]*|(?:meet-)?(?:our-|the-)?team|sales-team|meet-us|our-people|staff-directory|our-staff-members)(?:\/index)?(?:\.html?|\.aspx)?\/?$/i.test(p.pathname))links.add(p.pathname)}catch{}
 }
 if(!links.size){links.add('/about-us/staff/');links.add('/dealership/staff.htm')}
 const pages=await Promise.all([...links].slice(0,2).map(async path=>{const url=new URL(path,root);return staff(await get(url),url)}));
 const people=[...staff(html,root),...pages.flat()],unique=new Map();
 for(const p of people){if(!p.email){if(!people.some(x=>x.email&&x.name===p.name))unique.set('name:'+p.name,p);continue}const prev=unique.get(p.email);if(!unique.has(p.email)||prev?.name!==p.name)unique.set(p.email,unique.has(p.email)?null:p)}
 return [...unique.values()].filter(Boolean).sort((a,b)=>Number(/manager|director/i.test(a.role))-Number(/manager|director/i.test(b.role))).slice(0,80)
}


module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','no-store');
 if(req.method!=='POST'||!/^application\/json/i.test(req.headers['content-type']||'')||!['https://moetiv.com','https://www.moetiv.com'].includes(req.headers.origin))return res.status(403).json({});
 try{
 if(req.body.search){
 const {make='',model='',trim='',year='',zip,car_type,radius,facet,price='',sort='',page=0}=req.body.search;
 const invalid=()=>res.status(400).json({error:'Check your search filters.'});
 if(![make,model,trim].every(validOption)||!['new','used','certified','any'].includes(car_type)||year&&!/^(19|20)\d\d$/.test(year)||model&&!make||trim&&!model)return invalid();
 const params=car_type==='any'?{}:car_type==='certified'?{car_type:'used',is_certified:'1'}:car_type==='used'?{car_type:'used',exclude_certified:'true'}:{car_type:'new'};
 for(const [k,v] of Object.entries({year,make,model,trim}))if(v)params[k]=v;
 if(facet){
 if(!['make','model','trim','high_value_features','options_packages'].includes(facet)||facet==='model'&&!make||facet==='trim'&&!model)return invalid();
 if(car_type==='new'&&!year)params.year_range=(new Date().getFullYear()-1)+'-'+(new Date().getFullYear()+1);params.facets=facet+'|0|100|1';params.rows='0';
 }else{
 if(!/^\d{5}$/.test(zip)||!['10','20','25','30','40','50','75','100','150','200','250','500','1000','all'].includes(radius)||!Number.isInteger(page)||page<0||page>7||price&&!/^\d{4,6}$/.test(price)||!['','price','dist','miles'].includes(sort))return invalid();
 Object.assign(params,{zip,radius,rows:'12',start:String(page*12)});
 if(radius==='all'){delete params.radius;delete params.zip;if(sort==='dist')return invalid()}
 const allowed={"base_ext_color":["Beige","Black","Blue","Brown","Gold","Gray","Green","Orange","Pink","Purple","Red","Silver","White","Yellow"],"base_int_color":["Beige","Black","Blue","Brown","Gold","Gray","Green","Orange","Pink","Purple","Red","Silver","White","Yellow"],"body_type":["SUV","Pickup","Sedan","Hatchback","Coupe","Convertible","Minivan","Van","Wagon","Crossover"],"drivetrain":["AWD","4WD","FWD","RWD"],"transmission":["Automatic","Manual","CVT","Automanual"],"fuel_type":["Gasoline","Diesel","Electric","E85","Compressed Natural Gas"],"powertrain_type":["Combustion","BEV","HEV","MHEV","PHEV"],"seating_capacity":["2","3","4","5","6","7","8","9","10","12","15"],"doors":["2","3","4","5"],"cylinders":["3","4","5","6","8","10","12"],"dealer_type":["franchise","independent"],"flags":["carfax_1_owner","carfax_clean_title","price_change","has_price","min_photo_links"]};
 const filters=req.body.search;
 for(const [key,choices] of Object.entries(allowed)){
 const arr=filters[key];if(!arr)continue;
 if(!Array.isArray(arr)||arr.length>choices.length||arr.some(v=>!choices.includes(v)))return invalid();
 if(!arr.length)continue;
 if(key==='flags'){for(const flag of arr)params[flag]=flag==='price_change'?'negative':flag==='min_photo_links'?'1':'true'}
 else params[key]=arr.map(v=>v==='Gasoline'?'Unleaded,Premium Unleaded,Gasoline':v).join(',')
 }
 for(const key of ['high_value_features','options_packages']){
 const arr=filters[key];if(!arr)continue;
 if(!Array.isArray(arr)||arr.length>15||arr.some(v=>!validOption(v)||!v))return invalid();
 if(arr.length)params[key]=arr.join(',')
 }
 for(const [name,lo,hi,min,max] of [['price_range','minPrice','price',0,9999999],['year_range','year','maxYear',1900,2030],['miles_range','minMiles','maxMiles',0,9999999],['city_mpg_range','cityMin',null,0,999],['highway_mpg_range','hwyMin',null,0,999],['discounts_range','discount',null,0,999999],['dom_range',null,'days',0,99999]]){
 const low=lo&&filters[lo],high=hi&&filters[hi];
 if(!low&&!high||name==='year_range'&&!high)continue;
 if([low,high].some(v=>v&&!/^\d{1,7}$/.test(v)))return invalid();
 const start=low?Number(low):min,end=high?Number(high):max;
 if(start<min||end>max||start>end)return invalid();
 if(name==='year_range')delete params.year;
 params[name]=start+'-'+end
 }
 if(sort)Object.assign(params,{sort_by:sort,sort_order:'asc'});
 }
 const items=await market(req,null,null,AbortSignal.timeout(7500),params);
 return items?res.json(Array.isArray(items)?{items}:items):res.status(503).json({error:'Inventory unavailable. Try a listing link instead.'})
 }
 const u=new URL(req.body.url);if(u.href.length>2600||u.pathname==='/'&&!u.search)throw Error();
 const signal=AbortSignal.timeout(7500);
 safe(u);
 const vin=String(req.body.vin||'').toUpperCase();
 let result=await market(req,u,vin,signal);
 if(!result){
 const html=await read(u,signal).catch(()=>''),data=parse(html,vin||null);
 data.salesAddress=String(data.salesAddress||'').toLowerCase();
 if(!data.carVin||!vinYearMatches(data.carVin,data.carYear)||!data.carMake||!data.carModel||!data.storeName)return res.status(422).json({reason:'unverified'});
 if(data.carVin!==vin)result=await market(req,u,data.carVin,signal);
 if(!result){if(data.salesAddress&&host(data.salesAddress.split('@')[1])!==host(u.href))data.salesAddress='';result={...data,recordVersion:2,dealerWebsite:host(u.href),url:u.href,carPrice:data.carPrice?+data.carPrice:null,distance:null,daysListed:null,daysMarket:null};result.proof=proof(result)}
 }
 if(req.body.resolveContact===true&&!result.salesAddress){
 const contactSignal=AbortSignal.timeout(6000);
 const page=await read(new URL(result.url),contactSignal).catch(()=>'');
 const data=parse(page,result.carVin);
 const mailbox=String(data.salesAddress||'').toLowerCase();
 if(mailbox&&host(mailbox.split('@')[1])===host(result.url))result.salesAddress=mailbox;
 if(!result.salesAddress){const people=await directory(new URL(result.url)).catch(()=>[]);result.salesAddress=people.find(p=>p.email)?.email||''}
 result.contactChecked=true;result.proof=proof(result);
 }
 return res.json(result);

 }catch{return res.status(422).json({})}
};
