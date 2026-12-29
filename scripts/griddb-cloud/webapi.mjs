/**
 * The same many-container write over GridDB Cloud's Web API, which needs no native client:
 *   GRIDDB_WEBAPI_URL=https://<host>/griddb/v2 node --env-file=<env file> webapi.mjs [clean]
 * Creates and drops containers named ta2_probe_*; `clean` only drops ones left behind.
 */
const e=process.env;
const B=`${e.GRIDDB_WEBAPI_URL}/${e.GRIDDB_CLUSTER_NAME}/dbs/${e.GRIDDB_DATABASE}`;
const H={authorization:'Basic '+Buffer.from(e.GRIDDB_USERNAME+':'+e.GRIDDB_PASSWORD).toString('base64'),'content-type':'application/json'};
const call=async(m,p,b)=>{const r=await fetch(B+p,{method:m,headers:H,body:b&&JSON.stringify(b),signal:AbortSignal.timeout(25000)});const t=await r.text();return{s:r.status,t}};
const list=async()=>JSON.parse((await call('GET','/containers?limit=1000')).t).names;
const before=await list(); const old=before.filter(n=>/^ta2_probe_\d+(_\d+)?$/.test(n));
console.log(`containers: ${before.length}, left by the probe: ${old.length}, others: ${before.length-old.length}`);
if(old.length) console.log('cleanup HTTP',(await call('DELETE','/containers',old)).s);
if(process.argv[2]==='clean') process.exit();
const names=Array.from({length:30},(_,i)=>`ta2_probe_${Date.now()}_${i}`);
try{
 const mk=await Promise.all(names.map(n=>call('POST','/containers',{container_name:n,container_type:'TIME_SERIES',rowkey:true,columns:[{name:'source_timestamp',type:'TIMESTAMP'},{name:'value',type:'DOUBLE'},{name:'unit',type:'STRING'},{name:'received_at',type:'TIMESTAMP'},{name:'source',type:'STRING'}]})));
 console.log('create', [...new Set(mk.map(x=>x.s))].join());
 const at=i=>new Date(Date.UTC(2026,11,1)+i*1000).toISOString();
 const rows=(i,n)=>Array.from({length:n},(_,k)=>[at(i*100+k),k,'mm/s',at(i),'probe']);
 let ticks=0;const timer=setInterval(()=>ticks++,5);
 for(const n of [1,30]){const ms=[];let st=new Set();for(let i=0;i<7;i++){const t=Date.now();const r=await Promise.all(names.map(c=>call('PUT',`/containers/${c}/rows`,rows(i+(n>1?10:0),n))));ms.push(Date.now()-t);r.forEach(x=>st.add(x.s));}
  console.log(`Web API, 30 containers in parallel, ${n} reading(s) each: median ${ms.sort((a,b)=>a-b)[3]} ms, worst ${ms[6]} ms, HTTP ${[...st]}`);}
 clearInterval(timer);console.log('timer kept running:',ticks);
 const t=Date.now();const m=await call('PUT','/containers/rows',names.map(c=>({containerName:c,rows:rows(30,1)})));console.log(`Web API, one request for all 30: HTTP ${m.s} ${Date.now()-t} ms ${m.t.slice(0,160)}`);
 const c=await call('POST',`/containers/${names[29]}/rows`,{offset:0,limit:1000});console.log('last container holds',JSON.parse(c.t).total);
}finally{console.log('drop HTTP',(await call('DELETE','/containers',names)).s,'left:',(await list()).length)}
