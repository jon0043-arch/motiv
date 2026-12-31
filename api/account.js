const {neon}=require('@neondatabase/serverless');
const crypto=require('node:crypto');
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const token=()=>crypto.randomBytes(24).toString('hex');
const domain=process.env.MOETIV_REPLY_DOMAIN;
const enabled=!!(domain&&/^[a-z0-9.-]+$/.test(domain)&&process.env.MOETIV_RECEIVE_SECRET);
async function mail(to,subject,text,reply_to,key){
 const r=await fetch('https://api.resend.com/emails',{method:'POST',headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY,'Content-Type':'application/json','Idempotency-Key':key},body:JSON.stringify({from:process.env.MOTIV_FROM_EMAIL||'Moetiv <deals@moetiv.com>',to:[to],subject,text,reply_to}),signal:AbortSignal.timeout(8000)});
 if(!r.ok)throw Error('mail');return (await r.json()).id
}
async function limit(sql,key,max){
 const rows=await sql`insert into moe_limits(k,n) values(${hash(key+':'+Math.floor(Date.now()/600000))},1) on conflict(k) do update set n=moe_limits.n+1 where moe_limits.n<${max} returning n`;
 return !!rows.length
}
function suggest(text){
 if(/unsubscribe|do not (email|contact)|stop emailing|sold|no longer available|deposit|wire transfer|credit application/i.test(text))return '';
 if(!/out.the.door|\botd\b/i.test(text))return 'Thanks. Could you confirm availability and send an itemized out-the-door total including taxes, title, registration, dealer fees and any required add-ons?';
 if(/protection|nitrogen|etching|ceramic|add.on/i.test(text))return 'Thanks for the quote. Could you remove optional add-ons, identify any required charges and send a revised itemized out-the-door price?';
 return 'Thanks for the quote. Can you improve the selling price and confirm the revised out-the-door total, including any conditions on rebates or financing?'
}
module.exports=async(req,res)=>{
 res.setHeader('Cache-Control','private, no-store');
 const fail=(status,error)=>res.status(status).json({error});
 if(req.method!=='POST'||!/^application\/json/i.test(req.headers['content-type']||''))return fail(405,'POST required');
 const b=req.body||{},action=b.action;
 const receive=req.query?.receive;
 if(receive){
 if(!enabled||typeof receive!=='string'||!crypto.timingSafeEqual(Buffer.from(hash(receive)),Buffer.from(hash(process.env.MOETIV_RECEIVE_SECRET))))return fail(403,'Denied');
 }else if(!['https://moetiv.com','https://www.moetiv.com'].includes(req.headers.origin))return fail(403,'Origin');
 try{
 const sql=neon(process.env.DATABASE_URL);
 await sql.transaction([
 sql`create table if not exists moe_limits(k text primary key,n int,created timestamptz default now())`,
 sql`create table if not exists moe_codes(email text primary key,h text,expires timestamptz)`,
 sql`create table if not exists moe_sessions(h text primary key,email text,expires timestamptz)`,
 sql`create table if not exists moe_threads(id text primary key,owner text,listing text,vehicle text,dealer text,recipient text,vin text,created timestamptz default now(),unique(owner,vin,recipient))`,
 sql`create table if not exists moe_messages(id text primary key,thread text references moe_threads(id),sender text,body text,created timestamptz default now())`
 ]);
 if(receive){
 const id=b.data?.email_id;
 if(b.type!=='email.received'||!/^[-a-f0-9]{36}$/i.test(id))return res.json({ignored:true});
 const r=await fetch('https://api.resend.com/emails/receiving/'+id,{headers:{Authorization:'Bearer '+process.env.RESEND_API_KEY},signal:AbortSignal.timeout(7000)});
 if(!r.ok)throw Error('receive');
 const msg=await r.json();
 const addr=msg.to?.find(x=>x.toLowerCase().endsWith('@'+domain))?.toLowerCase();
 if(!addr||!/^deal-[a-f0-9]{48}@/.test(addr))return res.json({ignored:true});
 const thread=addr.split('@')[0].slice(5);
 const body=(msg.text||'Message received without plain text. Please request a text quote.').slice(0,18000);
 await sql`insert into moe_messages(id,thread,sender,body) select ${id},id,${'From '+String(msg.from).slice(0,200)},${body} from moe_threads where id=${thread} on conflict do nothing`;
 return res.json({ok:true})
 }
 const sid=req.cookies?.['__Host-moe']||'';
 const cookie=(v,t)=>res.setHeader('Set-Cookie','__Host-moe='+v+'; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age='+t);
 if(action==='logout'){await sql`delete from moe_sessions where h=${hash(sid)}`;cookie('',0);return res.json({ok:true})}
 if(action==='code'||action==='verify'){
 const email=String(b.email||'').trim().toLowerCase();
 if(!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email)||email.length>254)return fail(400,'Check email address');
 if(!await limit(sql,action+email,action==='code'?3:6)||!await limit(sql,action+req.headers['x-real-ip'],20))return fail(429,'Try again in ten minutes');
 const digest=v=>crypto.createHmac('sha256',process.env.RESEND_API_KEY).update(email+':'+v).digest('hex');
 if(action==='code'){
 const code=String(crypto.randomInt(100000,1000000));
 await sql.transaction([sql`delete from moe_limits where created<now()-interval '1 day'`,sql`delete from moe_sessions where expires<now()`,sql`delete from moe_codes where expires<now()`,sql`insert into moe_codes values(${email},${digest(code)},now()+interval '10 minutes') on conflict(email) do update set h=excluded.h,expires=excluded.expires`]);
 await mail(email,'Your Moetiv sign-in code','Enter '+code+' on Moetiv within 10 minutes. Never share it. If you did not request it, ignore this email.',undefined,token());return res.json({ok:true})
 }
 const raw=token();
 const rows=await sql`with used as (delete from moe_codes where email=${email} and h=${digest(String(b.code))} and expires>now() returning email) insert into moe_sessions select ${hash(raw)},email,now()+interval '7 days' from used returning email`;
 if(!rows.length)return fail(401,'Invalid or expired code');
 cookie(raw,604800);return res.json({ok:true})
 }
 const [user]=await sql`select email from moe_sessions where h=${hash(sid)} and expires>now()`;
 if(!user)return res.json({signedIn:false});
 const owner=user.email;
 if(action==='save'){
 const c=b.car||{};
 if(!/^https?:\/\//.test(c.url)||!/^([A-HJ-NPR-Z0-9]){17}$/.test(c.vin)||![c.name,c.dealer?.name,c.url,c.salesEmail||''].every(x=>typeof x==='string'&&x.length<2700&&!/[\r\n<>]/.test(x)))return fail(400,'Check listing details');
 await sql`insert into moe_threads(id,owner,listing,vehicle,dealer,recipient,vin) values(${token()},${owner},${c.url},${c.name.slice(0,160)},${c.dealer.name.slice(0,120)},${(c.salesEmail||'').toLowerCase()},${c.vin}) on conflict(owner,vin,recipient) do nothing`
 }
 if(action==='messages'||action==='send'){
 const [t]=await sql`select * from moe_threads where owner=${owner} and id=${b.id}`;
 if(!t)return fail(404,'Deal unavailable');
 if(action==='send'){
 if(!enabled||b.confirm!==true||!/^[-a-z0-9._+]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(t.recipient)||typeof b.text!=='string'||!b.text.trim()||b.text.length>2500)return fail(400,'Sending unavailable');
 if(!await limit(sql,'send'+owner,10))return fail(429,'Message limit reached');
 const messageId=await mail(t.recipient,'Vehicle inquiry · '+t.vin,b.text,'deal-'+t.id+'@'+domain,hash(t.id+':'+b.text));
 await sql`insert into moe_messages(id,thread,sender,body) values(${messageId},${t.id},'You',${b.text}) on conflict do nothing`
 }
 const messages=await sql`select sender,body,created from moe_messages where thread=${t.id} order by created desc limit 50`;
 const last=messages[0];
 const draft=!last?'Hello, I’m Moe, assisting a buyer interested in '+t.vehicle+' (VIN '+t.vin+'). Is it available? Please send an itemized out-the-door quote for ZIP [ZIP], including all dealer fees and conditional discounts.':last.sender==='You'?'':suggest(last.body.split(/\nOn .+wrote:|\n>/)[0]);
 return res.json({signedIn:true,messages:messages.reverse(),draft,enabled})
 }
 const threads=await sql`select id,vehicle,dealer,recipient,vin from moe_threads where owner=${owner} order by created desc limit 100`;
 return res.json({signedIn:true,email:owner,threads,enabled})
 }catch{return fail(503,'Unable to complete this request. Please try again later.')}
}