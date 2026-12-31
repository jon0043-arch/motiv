const https=require('node:https'),dns=require('node:dns').promises;
function safe(url){
 if(url.protocol!=='https:'||url.port||url.username||url.password||!/^([a-z0-9-]+\.)+[a-z]{2,63}$/.test(url.hostname))throw Error('address');
}
async function read(url, signal, hops=2,payload=null){
 safe(url);
 const ips=await dns.resolve4(url.hostname);
 const ip=ips.find(x=>!/^(?:0|10|127|169\.254|172\.(?:1[6-9]|2\d|3[01])|100\.(?:6[4-9]|[789]\d|1[01]\d|12[0-7])|192\.(?:0|168|88)|198\.(?:1[89]|51)|203\.0|22[4-9]|23\d|24\d|25[0-5])\./.test(x));
 if(!ip||signal.aborted)throw Error('address');
 return new Promise((resolve,reject)=>{
 const fail=()=>reject(Error('unavailable'));
 const req=https.request(url,{method:payload?"POST":"GET",agent:false,signal,family:4,lookup:(h,o,cb)=>cb(null,ip,4),headers:{...(payload?{'content-type':'application/x-www-form-urlencoded','content-length':Buffer.byteLength(payload)}:{}),accept:'text/html','user-agent':'MoetivListingReader/1.0 (+https://moetiv.com)'}},r=>{
 console.info('listing HTTP',r.statusCode);r.on('error',fail);
 if(!payload&&[301,302,303,307,308].includes(r.statusCode)&&hops&&r.headers.location){
 r.destroy();try{let next=new URL(r.headers.location,url);if(next.hostname.replace(/^www\./,'')!==url.hostname.replace(/^www\./,''))return fail();resolve(read(next,signal,hops-1))}catch{fail()}return}
 if(r.statusCode!==200||!/^text\/html/i.test(r.headers['content-type']||'')){r.destroy();return fail()}
 let size=0,parts=[];r.on('data',b=>{size+=b.length;if(size>4000000){r.destroy();fail()}else parts.push(b)});
 r.on('end',()=>resolve(Buffer.concat(parts).toString('utf8')));
 }).on('error',fail);req.end(payload||undefined)
 })
}

function attrs(tag){
 const out=Object.create(null);
 for(const m of tag.matchAll(/\s([a-z][\w:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/gi))out[m[1].toLowerCase()]=(m[2]??m[3]??m[4]??'').replace(/&amp;/gi,'&');
 return out
}
// Only conventional, same-site, VIN-specific POST forms. Never agree to
// text marketing, synthesize a phone number, or replay a challenged form.
function findForm(html,url,vin){
 safe(url);
 if(!/^[A-HJ-NPR-Z0-9]{17}$/.test(vin)||!url.href.toUpperCase().includes(vin)||/captcha|turnstile|<base\b/i.test(html))return null;
 const clean=html.replace(/<!--[\s\S]*?-->|<(script|template|noscript)\b[^>]*>[\s\S]*?<\/\1>/gi,'');
 outer:for(const m of clean.matchAll(/<form\b([^>]{0,2000})>([\s\S]*?)<\/form\s*>/gi)){
 const f=attrs(m[1]),body=m[2];
 if(!/^post$/i.test(f.method)||!f.action||f.onsubmit||f.enctype&&!/^application\/x-www-form-urlencoded$/i.test(f.enctype)||/credit|financ|trade.in|test.drive|schedule|subscribe|consent|by submitting|agree|<select\b|formaction|on(click|submit)|password|honeypot/i.test(body))continue;
 let target;try{target=new URL(f.action,url);safe(target)}catch{continue}
 if(target.origin!==url.origin||target.search||target.hash||!/^\/[a-z0-9/_-]*(?:contact|inquir[yie]+|availability|lead|request-price)[a-z0-9/_-]*\/?$/i.test(target.pathname))continue;
 const fields={},used=new Set();
 for(const t of body.matchAll(/<(input|textarea)\b([^>]{0,1500})>/gi)){
 const x=attrs(t[2]),n=x.name||'',key=n.toLowerCase().replace(/[-_]/g,'');
 if(x.type==='submit')continue;
 if(!n||!/^[-a-z0-9_]+$/i.test(n)||'disabled'in x||'readonly'in x||/checkbox|radio|file|password/i.test(x.type))continue outer;
 const kind=({firstname:'first',lastname:'last',fullname:'full',name:'full',email:'email',emailaddress:'email',comments:'message',comment:'message',message:'message',vin:'vin',vehiclevin:'vin',zipcode:'zip',zip:'zip'})[key];
 if(!kind){if(/^(phone|telephone|phonenumber)$/.test(key)&&!('required'in x))continue;continue outer}
 if(used.has(kind)||kind==='vin'&&x.value?.toUpperCase()!==vin||kind!=='vin'&&x.type==='hidden')continue outer;
 used.add(kind);fields[n]=kind
 }
 if(used.has('vin')&&used.has('email')&&used.has('message'))return {target,fields}
 }
 return null
}
async function submit(form,t,alias,message,send=read){
 const values={first:'Moe',last:'Moetiv',full:'Moe Moetiv',vin:t.vin,email:alias,message,zip:t.plan.zip};
 const data=new URLSearchParams();
 for(const [name,key] of Object.entries(form.fields))data.set(name,values[key]);
 const response=await send(form.target,AbortSignal.timeout(6500),0,data.toString());
 const visible=response.replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi,' ').replace(/<[^>]*>/g,' ').replace(/\s+/g,' ');
 if(/captcha|error|invalid|failed|try again/i.test(visible)||!/(?:we (?:have )?received your (?:request|inquiry|message)|your (?:request|message|inquiry) (?:has been|was) (?:sent|received|submitted)|thank you for (?:your inquiry|contacting us))/i.test(visible))throw Error('Delivery unconfirmed');
 return 'form-'+t.id
}
module.exports={read,safe,findForm,submit};
