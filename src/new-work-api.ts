import type { IncomingMessage } from "node:http";
import type { Queue } from "./state.ts";
import { InvalidWork, recentWork, recordWork, retryKey, workReceipt } from "./new-work.ts";

export async function newWorkApi(q:Queue,req:IncomingMessage,control:boolean,nonce:string,selected:()=>string|undefined){
  const ingress=Date.now();
  const reject=(status:number,error:string)=>({status,body:{protocol:1,error}});
  if(req.headers["x-control"]!==nonce||(req.method!=="GET"&&!control))return reject(403,"Refresh the dashboard.");
  if(req.headers["x-protocol"]!=="1")return reject(400,"Upgrade to a compatible v1 client.");
  const release=selected();
  if(!release || release==="development")return reject(409,"Open New work on the selected installed supervisor.");
  const base="/api/v1/new-work";
  if(req.method==="GET"){
    if(req.url===base)return {status:200,body:{protocol:1,release,recent:recentWork(q)}};
    const key=req.url?.slice(base.length+1);
    const receipt=key&&retryKey.test(key)&&workReceipt(q,key);
    return receipt?{status:200,body:receipt}:reject(404,"Receipt not found. Check the request key before resubmitting.");
  }
  const key=req.headers["x-request"],source=req.headers["x-source"],length=Number(req.headers["content-length"]);
  if(req.method!=="POST"||req.url!==base||typeof key!=="string"||!retryKey.test(key)||(source!=="dashboard"&&source!=="cli")||
    req.headers["content-type"]!=="application/json"||req.headers["transfer-encoding"]||!Number.isInteger(length)||length<2||length>16384)
    return reject(400,"Invalid request. Use a supported client.");
  const chunks:Buffer[]=[];
  for await(const chunk of req)chunks.push(chunk);
  let input:unknown;
  try{
    const bytes=Buffer.concat(chunks);
    if(bytes.length!==length)throw Error();
    input=JSON.parse(new TextDecoder("utf8",{fatal:true}).decode(bytes));
  }catch{return reject(400,"Invalid New work input.");}
  try{
    const body=recordWork(q,()=>selected()===release?release:undefined,source,key,input,ingress);
    return {status:202,body};
  }catch(e){
    if(e instanceof InvalidWork)return reject(409,e.message);
    throw e;
  }
}
