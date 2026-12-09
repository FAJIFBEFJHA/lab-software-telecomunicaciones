import https from "node:https";
import fs from "node:fs";
import assert from "node:assert/strict";

const [cert, key] = process.argv.slice(2);
if (!cert || !key) throw Error("Uso: node receptor.mjs certificado.pem clave.pem [--self-test]");
const tokens = new Map(["02","03"].map(n => [n.repeat(32), "esp32-" + n]));
const states = new Map();
const server = https.createServer({cert: fs.readFileSync(cert), key: fs.readFileSync(key)}, async (req,res) => {
  const bearer = /^Bearer ([0-9a-f]{64})$/.exec(req.headers.authorization ?? "");
  const node = bearer && tokens.get(bearer[1]);
  const reply = (code,data) => {
    res.writeHead(code, {"Content-Type":"application/json"});
    res.end(JSON.stringify({ok:code===200 || code===201,data,meta:{api_version:"v1"}}));
  };
  if (!node) return reply(401,{});
  if (!states.has(node)) states.set(node,{poll:0,last:null,pending:null});
  const s=states.get(node);
  if (req.method==="GET" && req.url==="/api/v1/device/config") {
    const cases=[[0,5000],[1,2000],[2,10],[0,5000],null,[1,2000]];
    const c=cases[Math.min(s.poll++,cases.length-1)];
    return c ? reply(200,{node_id:node,version:c[0],interval_ms:c[1]}) : reply(503,{});
  }
  if (req.method!=="POST" || req.url!=="/api/v1/telemetry") return reply(404,{});
  let raw="";
  for await (const chunk of req) { raw+=chunk; if(raw.length>4096) return reply(413,{}); }
  try {
    const m=JSON.parse(raw);
    assert.equal(m.node_id,node);
    assert(Number.isSafeInteger(m.seq) && m.seq>=0);
    assert([0,1].includes(m.value) && m.extensions.pir_simulated===true);
    assert(Number.isInteger(m.rssi) && m.rssi>=-127 && m.rssi<=0);
    assert([[0,5000],[1,2000]].some(([v,i])=>v===m.extensions.config_version && i===m.extensions.interval_ms));
    if(s.last?.raw===raw) return reply(200,{node_id:node,seq:m.seq});
    if(s.last && m.seq!==s.last.seq+1) return reply(409,{});
    if(!s.last && s.pending===null){s.pending=raw;return reply(503,{});}
    if(s.pending!==null && s.pending!==raw) return reply(409,{});
    s.pending=null;
    s.last={seq:m.seq,raw};
    console.log(Date.now(),node,m.seq,m.extensions.interval_ms);
    if (self && m.seq === 1) { res.destroy(); return; } // Simula pérdida del acuse tras aceptar.
    return reply(201,{node_id:node,seq:m.seq});
  } catch {return reply(400,{});}
});
const self=process.argv.includes("--self-test");
await new Promise(resolve=>server.listen(self?0:8443,self?"127.0.0.1":"0.0.0.0",resolve));
if(self){
  const call=(n,path,body)=>new Promise((resolve,reject)=>{
    const r=https.request({host:"127.0.0.1",port:server.address().port,path,method:body?"POST":"GET",
      ca:fs.readFileSync(cert),headers:{Authorization:"Bearer "+n.repeat(32)}},res=>{
      let raw="";res.on("data",c=>raw+=c);res.on("end",()=>resolve([res.statusCode,JSON.parse(raw)]));
    });r.on("error",reject);r.end(body);
  });
  try{
    for(const n of ["02","03"]){
      const node="esp32-"+n;
      for(const [code,v,i] of [[200,0,5000],[200,1,2000],[200,2,10],[200,0,5000],[503],[200,1,2000]]){
        const [rc,b]=await call(n,"/api/v1/device/config");assert.equal(rc,code);
        if(rc===200) assert.deepEqual(b.data,{node_id:node,version:v,interval_ms:i});
      }
      const m=JSON.stringify({node_id:node,seq:0,timestamp:null,value:0,rssi:-55,extensions:{pir_simulated:true,config_version:0,interval_ms:5000}});
      for(const [body,code] of [[m,503],[m+" ",409],[m,201],[m,200]]){
        const [rc,b]=await call(n,"/api/v1/telemetry",body);assert.equal(rc,code);
        if(code<300) assert.deepEqual(b,{ok:true,data:{node_id:node,seq:0},meta:{api_version:"v1"}});
      }
      const path = "/api/v1/telemetry";
      const next = JSON.stringify({...JSON.parse(m),seq:1,value:1,
        extensions:{pir_simulated:true,config_version:1,interval_ms:2000}});
      const gap = JSON.stringify({...JSON.parse(next),seq:3});
      assert.equal((await call(n,path,gap))[0],409);
      await assert.rejects(call(n,path,next),{code:"ECONNRESET"});
      assert.equal((await call(n,path,next+" "))[0],409);
      const [duplicate,ack] = await call(n,path,next);
      assert.equal(duplicate,200);
      assert.deepEqual(ack.data,{node_id:node,seq:1});
      const following = JSON.stringify({...JSON.parse(next),seq:2,value:0});
      assert.equal((await call(n,path,following))[0],201);
      assert.equal((await call(n==="02"?"03":"02",path,following))[0],400);
      assert.equal((await call("99",path,following))[0],401);
    }
    console.log("OK: receptor HTTPS, dos identidades, configuraciones, reintento y acuse");
  }finally{server.close();}
}
