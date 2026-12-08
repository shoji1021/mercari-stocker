'use strict';
const { spawn } = require('node:child_process');
function launch(profile, extra=[]) {
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  const proc = spawn(chrome, [`--user-data-dir=${profile}`,'--remote-debugging-pipe','--enable-unsafe-extension-debugging','--no-first-run','--no-default-browser-check',...extra,'about:blank'],{stdio:['ignore','ignore','ignore','pipe','pipe']});
  const w=proc.stdio[3], r=proc.stdio[4]; let id=0, buf=''; const wait=new Map(); const subs=new Set();
  r.on('data',d=>{buf+=d.toString('utf8');let i;while((i=buf.indexOf('\0'))>=0){const m=JSON.parse(buf.slice(0,i));buf=buf.slice(i+1);if(m.id){const p=wait.get(m.id);wait.delete(m.id);m.error?p.rej(new Error(p.method+': '+m.error.message)):p.res(m.result);}else for(const s of subs)s(m);}});
  const send=(method,params={},sessionId)=>new Promise((res,rej)=>{const n=++id;wait.set(n,{res,rej,method});w.write(JSON.stringify({id:n,method,params,sessionId})+'\0');});
  return {proc,send,on:f=>subs.add(f)};
}
module.exports={launch};
