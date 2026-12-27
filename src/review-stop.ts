import { createHash, randomUUID } from "node:crypto";
import type { Queue } from "./state.ts";

const key = (root: string) => "review-stop:" + root;
const read = (q: Queue, root: string) =>
  q.db.prepare("SELECT value FROM controls WHERE name=?").get(key(root));

// Call in the same transaction as commissioning or accepting a correction.
// A fresh generation revokes any earlier exception, even for identical bytes.
export function setReviewStop(q: Queue, root: string) {
  if (!q.db.isTransaction || !q.db.prepare("SELECT 1 FROM jobs WHERE id=? AND json_extract(task,'$.kind')='build'").get(root))
    throw Error("Expected an assignment in a write transaction");
  q.db.prepare("INSERT OR REPLACE INTO controls VALUES(?,?)")
    .run(key(root), JSON.stringify({generation:randomUUID()}));
  q.event(root,"Stop for my review requested");
}

// An exception applies only to the reviewed candidate. A subsequent draft,
// replacement or repair needs its own decision. Never clear a different hold.
function candidate(q: Queue, root: string) {
  const pin = q.db.prepare(`SELECT d.root,d.project,d.job,d.pr,d.head,d.tree,d.digest,
    json_extract(j.task,'$.base') base, j.task
    FROM deliveries d JOIN jobs j ON j.id=d.job AND j.project=d.project
    JOIN jobs r ON r.id=d.job||'-review' AND r.status='ready'
    WHERE d.root=? AND j.status='ready' AND d.digest IS NOT NULL
    AND ((d.pr IS NULL AND d.head IS NULL AND d.tree IS NULL)
      OR EXISTS(SELECT 1 FROM revisions v WHERE v.root=d.root AND v.job=d.job
      AND v.pr=d.pr AND v.head=d.head AND v.tree=d.tree AND v.base=json_extract(j.task,'$.base')))`).get(root);
  if(!pin || !/^[a-f0-9]{64}$/.test(String(pin.digest)) || !/^[a-f0-9]{40}$/.test(String(pin.base)))return;
  if(pin.pr===null){
    const snapshot=q.db.prepare("SELECT value FROM controls WHERE name=?").get("review-snapshot:"+pin.job);
    if(!snapshot)return;
    const {commit,tree,patch,base}=JSON.parse(String(snapshot.value));
    if(patch!==pin.digest||base!==pin.base)return;
    pin.head=commit;
    pin.tree=tree;
  }
  if(![pin.head,pin.tree].every(s=>/^[a-f0-9]{40}$/.test(String(s))))return;
  return pin;
}

function selection(q:Queue,root:string,value:unknown){
  const pin=candidate(q,root);
  if(!pin)return;
  const {project,job,pr,base,head,tree,digest}=pin;
  return {root,project,job,pr,base,head,tree,digest, selection:createHash("sha256").update(JSON.stringify([value,pin])).digest("hex")};
}

export function reviewStop(q:Queue,root:string){
  const row=read(q,root);
  if(!row)return;
  try{
    const {generation,released}=JSON.parse(String(row.value));
    if(typeof generation!=="string" || !generation)return {blocked:true};
    const offer=selection(q,root,generation);
    return {blocked:!offer || released!==offer.selection,offer};
  }catch{return {blocked:true};}
}

// Compare the caller's observation too. A stale caller must not consume an
// exception for a different job, head or tree on the same assignment.
export function assertReviewAllowed(q:Queue,target:{
  root:string;job:string;project:string;pr:number|null;head:string|null;
  tree:string|null;digest:string|null;base:string;
}){
  const stop=reviewStop(q,target.root);
  if(!stop)return;
  const pin=stop.offer;
  if(stop.blocked||!pin||pin.job!==target.job||pin.project!==target.project||
    pin.pr!==target.pr||pin.head!==target.head||pin.tree!==target.tree||
    pin.digest!==target.digest||pin.base!==target.base)
    throw Error("Stop for my review");
}

export function releaseReviewStop(q:Queue,root:string,selected:string){
  const current=reviewStop(q,root);
  if(!q.db.isTransaction || !current?.blocked || !current.offer || current.offer.selection!==selected)
    throw Error("Refresh the reviewed candidate before releasing the stop");
  q.db.prepare("UPDATE controls SET value=json_set(value,'$.released',?) WHERE name=?").run(selected,key(root));
  q.event(root,"Review stop released for "+current.offer.head);
}
