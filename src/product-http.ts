import type { IncomingMessage } from "node:http";
import type { productActions } from "./product-actions.ts";

// Dashboard checks loopback, Host, Origin, selection and read-only state.
// Never accept decisions from query strings, forms or historical comments.
export async function productResponse(req:IncomingMessage,path:string,nonce:string,control:boolean,actions:ReturnType<typeof productActions>){
  const target=path.slice("/api/v1/product/".length);
  const reject=(status:number,error:string)=>({status,body:{protocol:1,error}});
  if(req.headers["x-control"]!==nonce) return reject(403,"Authentication required");
  if(req.method==="GET"){
    const body=actions.inspect(target);
    return body ? {status:body.choices?409:200,body} : reject(404,"Unknown product target");
  }
  const key=req.headers["x-request"],surface=req.headers["x-source"];
  if(!control || req.method!=="POST") return reject(403,"Local controls required");
  if(!/^[-a-z0-9]{1,80}$/.test(target) || req.headers["x-protocol"]!=="1" ||
    req.headers["content-type"]!=="application/json" || req.headers["transfer-encoding"] ||
    typeof key!=="string" || (surface!=="cli" && surface!=="dashboard"))
    return reject(400,"Invalid product request or protocol");
  const size=Number(req.headers["content-length"]);
  if(!Number.isSafeInteger(size)||size<1||size>32768) return reject(400,"Invalid request size");
  const chunks:Buffer[]=[];
  let bytes=0;
  for await (const chunk of req) {
    bytes+=chunk.length;
    if(bytes>size) return reject(400,"Invalid request size");
    chunks.push(chunk);
  }
  if(bytes!==size) return reject(400,"Incomplete request");
  try {
    return {status:200,body:actions.submit(nonce,target,key,surface,JSON.parse(Buffer.concat(chunks).toString("utf8")))};
  } catch {
    return reject(409,"Decision not recorded. Refresh the target and check the release, selection, reason and retry key.");
  }
}
