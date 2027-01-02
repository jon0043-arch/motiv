const crypto=require('node:crypto');
const vinPattern=/^[A-HJ-NPR-Z0-9]{17}$/;
const yearCodes='ABCDEFGHJKLMNPRSTVWXY123456789';
const vinYearMatches=(vin,year)=>vinPattern.test(vin||'')&&Number.isInteger(+year)&&+year>=1980&&+year<=new Date().getFullYear()+2&&yearCodes[(+year-1980)%30]===vin[9];
const clean=x=>typeof x==='string'&&!/[<>\x00-\x1f]/.test(x)?x.trim().slice(0,160):'';
const number=x=>x!==null&&x!==undefined&&x!==''&&Number.isFinite(+x)&&+x>=0?+x:null;
const host=x=>{try{return new URL(/^https?:\/\//i.test(x)?x:'https://'+x).hostname.replace(/^www\./,'')}catch{return ''}};
function proof(record){
 const secret=process.env.MOETIV_RECEIVE_SECRET;if(!secret)return '';
 const signed={version:record.recordVersion||1,dealerWebsite:record.dealerWebsite||'',vin:record.carVin,year:String(record.carYear),make:record.carMake,model:record.carModel,dealer:record.storeName,email:record.salesAddress||'',url:record.url,price:record.carPrice??null,miles:record.miles??null,condition:record.condition||'',photo:record.photo||''};
 return crypto.createHmac('sha256',secret).update(JSON.stringify(signed)).digest('hex');
}
function canonical(x){
 const b=x.build||{},d=x.dealer||x.mc_dealership||{},vin=String(x.vin||'').toUpperCase(),year=String(b.year||'');
 if(!vinYearMatches(vin,year)||!clean(b.make)||!clean(b.model)||!clean(d.name))return null;
 let u;try{u=new URL(x.vdp_url);if(u.protocol!=='https:'||u.username||u.password||u.port||/\.(?:example|test|invalid|localhost)$/.test(u.hostname))return null}catch{return null}
 // A corporate dealer group's headquarters is not the location of every branch.
 const website=host(d.website||d.domain||'');
 if(website&&website!==host(u.href))return null;
 const country=String(d.country||x.country||'').trim().toLowerCase();
 if(country&&!['us','usa','united states','united states of america'].includes(country))return null;
 const postal=String(d.zip||d.postal_code||'').trim();
 if(postal&&!/^\d{5}(?:-\d{4})?$/.test(postal))return null;
 const raw=String(x.inventory_type||x.car_type||'').toLowerCase(),cert=[true,1,'1','true'].includes(x.is_certified);
 const condition=cert?'certified':raw==='new'?'new':raw==='used'?'used':'';
 const email=clean(d.seller_email).toLowerCase(),price=number(x.price);
 const r={recordVersion:2,dealerWebsite:website,carVin:vin,carYear:year,carMake:clean(b.make),modelBase:clean(b.model),trim:clean(b.trim),carModel:[clean(b.model),clean(b.trim)].filter(Boolean).join(' '),storeName:clean(d.name),salesPhone:clean(d.phone),salesAddress:/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(email)?email:'',carPrice:price>=1000&&price<1e8?price:null,url:u.href,city:clean(d.city),miles:number(x.miles),distance:number(x.dist),condition,bodyType:clean(b.body_type),daysListed:number(x.dos_active),daysMarket:number(x.dom_active??x.dom),photo:(x.media?.photo_links||[]).find(v=>typeof v==='string'&&v.startsWith('https://')&&!/[?&]api_key=/i.test(v))||''};
 if(r.distance!==null)r.distance=Math.round(r.distance);
 r.proof=proof(r);return r;
}
function matches(c,record){
 return c&&record?.recordVersion===2&&vinYearMatches(record.carVin,record.carYear)&&c.vin===record.carVin&&c.url===record.url&&c.name===[record.carYear,record.carMake,record.carModel].join(' ')&&c.dealer?.name===record.storeName&&String(c.salesEmail||'').toLowerCase()===(record.salesAddress||'')&&!!record.proof&&proof(record)===record.proof;
}
module.exports={canonical,vinYearMatches,proof,matches,host};
