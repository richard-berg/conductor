// Client only. Never open a queue or execute a local worker.
import { createInterface } from "node:readline/promises";
import { decisionLink } from "./decision-cli.ts";
import type { assignmentPreview } from "./assignment-control.ts";

type View=ReturnType<typeof assignmentPreview>;
const origin="http://127.0.0.1:43127";
const safe=(value:string)=>value.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g," ");
export async function assignmentClient(args:string[],ask:(question:string)=>Promise<string>,send=fetch,print=(line:string)=>console.log(line)){
  const [target="",mode]=args;
  const receipt=mode==="--receipt" && /^[a-f0-9-]{36}$|^[a-f0-9]{64}$/.test(target);
  const link=decisionLink(target);
  if(args.length>2 || (mode!==undefined && !receipt) || (!receipt && !link && !/^[-a-z0-9]{1,80}$/.test(target)))
    throw Error("Supply one GitHub issue or PR link, or assignment KEY --receipt.");
  const options=()=>({redirect:"error" as const,signal:AbortSignal.timeout(2000)});
  let retry:string|undefined;
  try{
    const page=await send(origin+"/assignments",options());
    const nonce=page.ok && /nonce="([a-f0-9]{48})"/.exec(await page.text())?.[1];
    if(!nonce)throw Error();
    const headers={origin,"x-control":nonce,"x-protocol":"1"};
    const path=origin+"/api/v1/"+(receipt?"assignment-receipts/":"assignments/")+(link?.path??target);
    const response=await send(path,{...options(),headers});
    const data=await response.json();
    if(data.protocol!==1)throw Error();
    if(!response.ok || receipt){print(JSON.stringify(data,null,2));return response.ok?0:1}
    const view=data as View;
    if(!view.release || !view.choices.length || view.selector!==(link?.selector??target))throw Error();
    print(safe(target+" · "+view.release));
    const select=async (prompt:string,n:number)=>{
      const choice=(await ask(prompt+" [Enter to leave] ")).trim();
      return /^[1-9]\d*$/.test(choice) && Number(choice)<=n ?Number(choice)-1:-1;
    };
    if(view.choices.length>1)
      view.choices.forEach((v,i)=>print(safe((i+1)+". "+v.root+" · "+v.objective+" · "+v.decision.stage+" · "+(v.decision.candidate.head??v.decision.candidate.patch??"No candidate"))));
    const item=view.choices[view.choices.length===1?0:await select("Choose an assignment",view.choices.length)];
    if(!item)return 0;
    const {decision:d,root,selection,options:choices}=item;
    print(JSON.stringify({root,objective:item.objective,target:d.target,candidate:d.candidate,commit:item.commit,tree:item.tree,
      phase:d.stage,active:d.active,next:d.next,repairs:d.repairs,findings:item.findings,reports:item.reports,
      blockers:d.blockers,inspection:item.inspection,receipts:item.receipts},null,2));
    if(!choices.length)return 0;
    choices.forEach((o,i)=>print(safe((i+1)+". "+o.effect)));
    const option=choices[await select("Select the effect to request",choices.length)];
    if(!option)return 0;
    const {action}=option;
    const feedback=action==="changes"?(await ask("Correction [Enter to leave] ")).trim():"";
    if(action==="changes" && !feedback)return 0;
    const stop=action==="changes" && !item.inspection && /^y(es)?$/i.test((await ask("Stop for my review before readiness and merge? [y/N] ")).trim());
    retry=crypto.randomUUID();
    const result=await send(path,{...options(),method:"POST",headers:{...headers,"content-type":"application/json","x-source":"cli","x-request":retry},
      body:JSON.stringify({root,selection,action,feedback,stop})});
    const value=await result.json();
    if(value.protocol!==1 || (!result.ok && ![400,403,409].includes(result.status)) ||
       (result.ok && (!value.id || value.root!==root || value.action!==action || value.selection!==selection)))throw Error();
    print(JSON.stringify(value,null,2));
    return result.ok?0:1;
  }catch{
    throw Error(retry?"Outcome unknown. Look up with assignment "+retry+" --receipt":"No request sent. Check the installed supervisor and v1 client.");
  }
}

export async function assignmentCli(args:string[]){
  const cli=process.stdin.isTTY?createInterface({input:process.stdin,output:process.stdout}):undefined;
  try{return await assignmentClient(args,prompt=>cli?cli.question(prompt):Promise.resolve(""))}
  catch(e){console.error((e as Error).message);return 1}
  finally{cli?.close()}
}
