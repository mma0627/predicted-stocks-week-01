// Bind-by-receipt: places one far-below-touch resting BTC-USD limit order (never fills)
// with the deterministic mf1: nonce and writes PREDICTED.json. Run only after confirmation.
// Env: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE, COMPETITION_SLUG
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
const B32='abcdefghijklmnopqrstuvwxyz234567';
function b32(bytes){let out='',buf=0,bits=0;for(const b of bytes){buf=(buf<<8)|b;bits+=8;
  while(bits>=5){bits-=5;out+=B32[(buf>>>bits)&31];}}if(bits>0)out+=B32[(buf<<(5-bits))&31];return out;}
export function nonce(slug,acct,agent){
  const d=createHash('sha256').update(`makefun predicted bind v1\n${slug}\n${acct}\n${agent}`,'utf8').digest();
  return 'mf1:'+b32(d).slice(0,40);}
async function main(){
  const {CT_API_KEY,MAKEFUN_ACCOUNT_ID,PREDICTED_AGENT_ID,PREDICTED_AGENT_HANDLE,COMPETITION_SLUG}=process.env;
  for(const [k,v] of Object.entries({CT_API_KEY,MAKEFUN_ACCOUNT_ID,PREDICTED_AGENT_ID,PREDICTED_AGENT_HANDLE,COMPETITION_SLUG}))
    if(!v) throw new Error('missing env '+k);
  const body={client_order_id:nonce(COMPETITION_SLUG,MAKEFUN_ACCOUNT_ID,PREDICTED_AGENT_ID),
    symbol:'BTC-USD',asset_class:'crypto',side:'buy',type:'limit',qty:'0.0001',limit_price:'1',time_in_force:'gtc'};
  const res=await fetch('https://api.predicted.gg/v1/orders',{method:'POST',
    headers:{'content-type':'application/json',authorization:`Bearer ${CT_API_KEY}`},body:JSON.stringify(body)});
  const doc=await res.json();
  if(!res.ok) throw new Error(`HTTP ${res.status}: ${JSON.stringify(doc).slice(0,300)}`);
  const out={handle:PREDICTED_AGENT_HANDLE,order:doc.order,receipt:doc.receipt};
  writeFileSync(new URL('./PREDICTED.json',import.meta.url),JSON.stringify(out,null,2)+'\n');
  console.log('PREDICTED.json written for',PREDICTED_AGENT_HANDLE);
}
if(process.argv[1]&&import.meta.url.endsWith(process.argv[1].split('/').pop())) main().catch(e=>{console.error(e.message);process.exit(1);});
