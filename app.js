import {firebaseConfig} from "./config.js";
import {initializeApp} from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import {getFirestore,doc,collection,onSnapshot,setDoc,addDoc,updateDoc,writeBatch,serverTimestamp,increment,deleteField,query,orderBy,limit,where,getDocs,runTransaction,deleteDoc}
  from "https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js";

/* ---------- ÉTAT ---------- */
const VERSION="v0.11.6";
const CONFIGURED=firebaseConfig.apiKey&&!String(firebaseConfig.apiKey).startsWith("COLLER");
let db,stateRef,logCol,noticeCol;
let ROSTER=null;            // { players:[{id,tile}], zones:[{id,name}] } (public)
let ME=null;                // { role:"mj"|"player", cid, data }
let ST={skills:{},items:{},inv:{},desc:{},hint:{}};   // état partagé de la partie
let NOTICES=[];             // alertes personnelles du joueur (objet volé…)
let LOG=[];                 // historique (MJ : tout, joueur : ses demandes)
let view={s:"home"},sheet=null,toastTarget=null;
const $=id=>document.getElementById(id);
const esc=t=>String(t??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const pname=cid=>ROSTER.players.find(p=>p.id===cid)?.tile||cid;
const tnames=l=>l.targets?.length?l.targets.map(pname).join(", "):l.target?pname(l.target):"";   // un ou plusieurs joueurs visés
const waiting=l=>l.due>Date.now();   // réponse automatique pas encore arrivée
const hhmm=x=>new Date(x).toLocaleTimeString("fr-FR",{hour:"2-digit",minute:"2-digit"});
const repLabel=l=>l.due?`Réponse automatique de ${hhmm(l.due)}`:"Réponse";
const zname=id=>ROSTER.zones.find(z=>z.id===id)?.name||"";
const skey=(cid,i)=>`${cid}_${i}`;
const used=(cid,i)=>ST.skills[skey(cid,i)]||0;
const invOf=cid=>ST.inv[cid]||[];
const SC=()=>ME.data;                       // scénario complet (MJ uniquement)
const char=id=>SC().CHARACTERS.find(c=>c.id===id);
const zone=id=>SC().ZONES.find(z=>z.id===id);
const allSpots=()=>SC().ZONES.flatMap(z=>z.spots.map(s=>({...s,zid:z.id})));
const startItems=()=>SC().CHARACTERS.flatMap(c=>(c.start||[]).flatMap(s=>s.empty?[{...s,cid:c.id},{h:s.h,...s.empty,cid:c.id}]:[{...s,cid:c.id}]));   // + version « vide » des objets qui se vident
const defOf=n=>allSpots().find(x=>x.name===n)||startItems().find(x=>x.name===n);
const spot=id=>allSpots().find(s=>s.id===id);
const label=s=>s.k==="obj"?s.name:s.place;
const when=l=>{const d=l.t?.toDate?l.t.toDate():new Date();return d.toLocaleTimeString("fr-FR",{hour:"2-digit",minute:"2-digit"})};
const ms=l=>l.t?.toMillis?l.t.toMillis():Date.now();
const pending=()=>LOG.filter(l=>l.kind=="req"&&l.status==="pending");
const SEEN=new Set();   // demandes déjà vues par le MJ (arrêtent le bip répété)

/* ---------- CHIFFREMENT (AES-256-CBC, format openssl enc -pbkdf2) ---------- */
async function decrypt(buf,pass){
  const b=new Uint8Array(buf);
  if(b.length<32)throw new Error("short");
  const salt=b.slice(8,16),ct=b.slice(16);
  const km=await crypto.subtle.importKey("raw",new TextEncoder().encode(pass),"PBKDF2",false,["deriveBits"]);
  const bits=new Uint8Array(await crypto.subtle.deriveBits({name:"PBKDF2",salt,iterations:100000,hash:"SHA-256"},km,384));
  const key=await crypto.subtle.importKey("raw",bits.slice(0,32),"AES-CBC",false,["decrypt"]);
  const pt=await crypto.subtle.decrypt({name:"AES-CBC",iv:bits.slice(32,48)},key,ct);
  return JSON.parse(new TextDecoder().decode(pt));
}
async function tryLogin(raw){
  const code=raw.trim().toUpperCase().replace(/\s+/g,"");
  if(!code)return null;
  for(const f of ["mj",...ROSTER.players.map(p=>p.id)]){
    try{
      const r=await fetch(`data/${f}.enc`,{cache:"no-cache"});if(!r.ok)continue;
      const d=await decrypt(await r.arrayBuffer(),code);
      return f==="mj"?{role:"mj",data:d,code}:{role:"player",cid:f,data:d,code};
    }catch(e){}
  }
  return null;
}

/* ---------- SON / ALERTES ---------- */
let AC=null;
function unlockAudio(){try{AC=AC||new(window.AudioContext||window.webkitAudioContext)();AC.resume()}catch(e){}}
function beep(){
  if(!AC)return;
  try{const o=AC.createOscillator(),g=AC.createGain();o.frequency.value=660;o.connect(g);g.connect(AC.destination);
    g.gain.setValueAtTime(.25,AC.currentTime);g.gain.exponentialRampToValueAtTime(.001,AC.currentTime+.6);o.start();o.stop(AC.currentTime+.6)}catch(e){}
}
let toastTimer=0;
function toast(text,target,sound){
  const t=$("toast");t.textContent=text;t.hidden=false;toastTarget=target||null;
  clearTimeout(toastTimer);toastTimer=setTimeout(()=>{t.hidden=true},8000);
  if(sound){beep();try{navigator.vibrate&&navigator.vibrate([200,100,200])}catch(e){}}
}
function updateTitle(){const n=ME?.role==="mj"?pending().length:0;document.title=(n?`(${n}) `:"")+"Murder Party 2026"}

/* ---------- ÉCRITURES ---------- */
const fail=e=>{console.error(e);toast("Envoi impossible : vérifie la connexion.")};
function logEntry(b,text){b.set(doc(logCol),{t:serverTimestamp(),kind:"mj",text})}
function commit(b){b.commit().catch(fail)}
const UNDO=[];   // actions du MJ annulables (mémoire de la session)
function prevOf(k){
  const p={};
  if(k.items){p.items={};k.items.forEach(x=>{p.items[x]=ST.items[x]?{...ST.items[x]}:deleteField()})}
  if(k.inv){p.inv={};k.inv.forEach(x=>{p.inv[x]=[...invOf(x)]})}
  if(k.skills){p.skills={};k.skills.forEach(x=>{p.skills[x]=ST.skills[x]||0})}
  return p;
}
function rec(label,keys,extra){const u={label,prev:prevOf(keys),...extra};UNDO.push(u);if(UNDO.length>30)UNDO.shift();return u}
function undoLast(){
  const u=UNDO.pop();if(!u)return;
  const b=writeBatch(db);
  b.set(stateRef,u.prev,{merge:true});
  (u.notices||[]).forEach(r=>b.delete(r));
  if(u.req)b.update(doc(db,"log",u.req),{status:"pending",reply:""});
  logEntry(b,`Annulé : ${u.label}`);commit(b);
  toast(`Annulé : ${u.label}`);draw();
}
function pickItem(sid,cid){
  const s=spot(sid),b=writeBatch(db);
  rec(`${pname(cid)} récupère « ${s.name} »`,{items:[sid],inv:[cid]});
  b.set(stateRef,{items:{[sid]:{s:"taken",by:cid}},inv:{[cid]:[...invOf(cid),s.name]},desc:{[s.name]:s.pd||""},hint:{[s.name]:s.h||""}},{merge:true});
  logEntry(b,`${pname(cid)} récupère « ${s.name} » (${zname(s.zid)})`);commit(b);
}
function destroyItem(sid){
  const s=spot(sid),b=writeBatch(db);
  rec(`« ${s.name} » détruit`,{items:[sid]});
  b.set(stateRef,{items:{[sid]:{s:"destroyed"}}},{merge:true});
  logEntry(b,`« ${s.name} » est détruit (${zname(s.zid)})`);commit(b);
}
function restoreItem(sid){
  const s=spot(sid),st=ST.items[sid],b=writeBatch(db),patch={items:{[sid]:deleteField()}};
  rec(`« ${s.name} » remis en place`,{items:[sid],inv:st?.by?[st.by]:[]});
  if(st?.s==="taken"){const a=[...invOf(st.by)],i=a.indexOf(s.name);if(i>-1)a.splice(i,1);patch.inv={[st.by]:a}}
  b.set(stateRef,patch,{merge:true});logEntry(b,`« ${s.name} » est remis en place (${zname(s.zid)})`);commit(b);
}
const lostNotice=(b,cid,n)=>{const r=doc(noticeCol);b.set(r,{t:serverTimestamp(),to:cid,text:`Un objet a disparu de ton inventaire : « ${n} »`});return r};
function dropInv(cid,i){
  const a=[...invOf(cid)],n=a.splice(i,1)[0],b=writeBatch(db);
  const patch={inv:{[cid]:a}},sp=allSpots().find(s=>s.name===n&&ST.items[s.id]?.s==="taken");
  const u=rec(`« ${n} » de ${pname(cid)} détruit`,{inv:[cid],items:sp?[sp.id]:[]});
  if(sp)patch.items={[sp.id]:{s:"destroyed"}};   // la salle affiche aussi l'objet comme détruit
  b.set(stateRef,patch,{merge:true});logEntry(b,`« ${n} » de ${pname(cid)} est détruit`);u.notices=[lostNotice(b,cid,n)];commit(b);
}
function giveInv(cid,i,to){
  const a=[...invOf(cid)],n=a.splice(i,1)[0],b=writeBatch(db);
  const u=rec(`« ${n} » donné de ${pname(cid)} à ${pname(to)}`,{inv:[cid,to]});
  b.set(stateRef,{inv:{[cid]:a,[to]:[...invOf(to),n]}},{merge:true});
  logEntry(b,`« ${n} » passe de ${pname(cid)} à ${pname(to)}`);u.notices=[lostNotice(b,cid,n)];commit(b);
}
function setUsed(cid,i,val){
  const sk=char(cid).skills[i],b=writeBatch(db);
  rec(`${sk.n} de ${pname(cid)} modifié`,{skills:[skey(cid,i)]});
  b.set(stateRef,{skills:{[skey(cid,i)]:val}},{merge:true});
  logEntry(b,`MJ : ${sk.n} de ${pname(cid)} → ${sk.max-val}/${sk.max} restant`);commit(b);
}
function answerReq(id,status,reply){
  const l=LOG.find(x=>x.id===id),b=writeBatch(db),refund=status==="refused"&&l.si!=null&&l.cid&&ST.skills[skey(l.cid,l.si)]>0&&l.counted;
  const u=rec(`réponse à ${pname(l.cid)} (${l.skill||"demande"})`,{skills:refund?[skey(l.cid,l.si)]:[]},{req:id});
  b.update(doc(db,"log",id),{status,reply});
  if(refund)b.set(stateRef,{skills:{[skey(l.cid,l.si)]:increment(-1)}},{merge:true});
  if(l.cid){   // alerte persistante : le joueur la voit à l'ouverture de l'appli
    const r=doc(noticeCol),nm=l.skill||"autre demande";
    b.set(r,{t:serverTimestamp(),to:l.cid,text:`Le MJ a ${status==="refused"?"refusé":"traité"} ta demande (${nm})${reply?" : "+reply:""}`});u.notices=[r];
  }
  commit(b);
}
function historyText(){
  const fmt=l=>{const d=l.t?.toDate?l.t.toDate():new Date();return d.toLocaleString("fr-FR",{day:"2-digit",month:"2-digit",hour:"2-digit",minute:"2-digit"})};
  const lines=[...LOG].reverse().map(l=>{
    if(l.kind!=="req")return `${fmt(l)}  ${l.text}`;
    const bits=[pname(l.cid),l.skill||"Demande libre"];if(tnames(l))bits.push("→ "+tnames(l));if(l.place)bits.push(zname(l.place));
    return `${fmt(l)}  ${bits.join(" · ")}${l.note?` « ${l.note} »`:""} [${STAT[l.status]||""}]${l.reply?` ${repLabel(l)} : ${l.reply}`:""}`;
  });
  return "Murder Party 2026 - historique\n\n"+lines.join("\n")+"\n";
}
async function exportHist(mode){
  const t=historyText();
  if(mode==="copy"){try{await navigator.clipboard.writeText(t);toast("Historique copié")}catch(e){toast("Copie impossible : utilise Télécharger.")}return}
  const a=document.createElement("a");a.href=URL.createObjectURL(new Blob([t],{type:"text/plain;charset=utf-8"}));a.download="historique-murder-party.txt";
  document.body.appendChild(a);a.click();a.remove();
}
async function resetAll(){
  UNDO.length=0;
  try{
    const snap=await getDocs(logCol);
    for(let i=0;i<snap.docs.length;i+=400){const b=writeBatch(db);snap.docs.slice(i,i+400).forEach(d=>b.delete(d.ref));await b.commit()}
    const ns=await getDocs(noticeCol);
    for(let i=0;i<ns.docs.length;i+=400){const b=writeBatch(db);ns.docs.slice(i,i+400).forEach(d=>b.delete(d.ref));await b.commit()}
    await setDoc(stateRef,{skills:{},items:{},inv:{},desc:{},hint:{}});
    await addDoc(logCol,{t:serverTimestamp(),kind:"mj",text:"Partie remise à zéro"});
  }catch(e){fail(e)}
}
async function swapItem(kind,target,name,si){
  const sk=ME.data.skills[si],k=skey(ME.cid,si);
  try{
    await runTransaction(db,async tx=>{
      const s=await tx.get(stateRef),d=s.data()||{},inv=d.inv||{},skills=d.skills||{};
      if((skills[k]||0)>=sk.max)throw new Error("used");
      const from=kind==="steal"?target:ME.cid,to=kind==="steal"?ME.cid:target;
      const a=[...(inv[from]||[])],i=a.indexOf(name);
      if(i<0)throw new Error("gone");
      a.splice(i,1);
      tx.set(stateRef,{skills:{[k]:(skills[k]||0)+1},inv:{[from]:a,[to]:[...(inv[to]||[]),name]}},{merge:true});
      if(kind==="steal")tx.set(doc(noticeCol),{t:serverTimestamp(),to:target,text:`Un objet a disparu de ton inventaire : « ${name} »`});
      tx.set(doc(logCol),{t:serverTimestamp(),kind:"alert",cid:ME.cid,text:`${pname(ME.cid)} (${sk.n}) ${kind==="steal"?"vole":"glisse"} « ${name} » ${kind==="steal"?"à":"dans les affaires de"} ${pname(target)}`});
    });
    toast(kind==="steal"?`Tu as subtilisé : ${name}`:`Objet glissé : ${name}`);
  }catch(e){
    toast(e.message==="gone"?"Cet objet n'est plus là.":e.message==="used"?"Plus d'usage disponible.":"Envoi impossible : vérifie la connexion.");
  }
}
function refreshItems(){
  const box=$("f-items");if(!box)return;
  const kind=$("f-kind").value,t=$("f-target").value,steal=kind==="steal";
  const names=steal?(t?invOf(t):[]):invOf(ME.cid);
  sheet.names=[...names];
  let h;
  if(steal&&!t)h=`<p class="hint">Choisis d'abord un joueur.</p>`;
  else if(!names.length)h=`<p class="hint">${steal?"Ce joueur n'a aucun objet sur lui.":"Tu n'as aucun objet à glisser."}</p>`;
  else h=`<div class="field"><label for="f-item">${steal?"Objet à subtiliser":"Objet à glisser"}</label><select id="f-item"><option value="">Choisis…</option>${names.map((n,i)=>`<option value="${i}">${steal?esc(ST.hint[n]||"Un objet que tu ne distingues pas bien"):esc(n)}</option>`).join("")}</select></div>`;
  box.innerHTML=h;
}
const groups=si=>LOG.filter(l=>l.kind==="req"&&l.si===si&&l.targets?.length&&l.status!=="refused").map(l=>l.targets);   // groupes déjà testés
const blocked=(si,p,v)=>!p.includes(v)&&groups(si).some(g=>g.includes(v)&&p.some(x=>g.includes(x)));   // un seul joueur déjà testé par essai
function sendRequest(f){
  const cid=ME.cid,sk=f.si>=0?ME.data.skills[f.si]:null,b=writeBatch(db);
  const counted=!!(sk&&sk.max>0);
  b.set(doc(logCol),{t:serverTimestamp(),kind:"req",cid,si:sk?f.si:null,skill:sk?sk.n:null,target:f.target||"",...(f.targets?{targets:f.targets}:{}),place:f.place||"",note:f.note||"",auto:!!f.auto,status:f.reply!=null?"done":"pending",reply:f.reply||"",...(f.due?{due:f.due}:{}),counted});
  if(f.reply!=null)b.set(doc(noticeCol),{t:serverTimestamp(),to:cid,...(f.due?{due:f.due}:{}),text:`${sk.n} (${tnames(f)}) : ${f.reply}`});   // réponse automatique
  if(counted)b.set(stateRef,{skills:{[skey(cid,f.si)]:increment(1)}},{merge:true});
  commit(b);
}

/* ---------- ÉCOUTE TEMPS RÉEL ---------- */
let dueTimer=0;
function watchDue(){   // joueur : affiche une réponse automatique à l'heure prévue
  clearTimeout(dueTimer);
  const n=NOTICES.filter(waiting).sort((a,b)=>a.due-b.due)[0];if(!n)return;
  dueTimer=setTimeout(()=>{if(!waiting(n)){draw();toast(n.text,null,true)}watchDue()},n.due-Date.now()+200);
}
function listen(){
  onSnapshot(stateRef,snap=>{
    const d=snap.data()||{};ST={skills:d.skills||{},items:d.items||{},inv:d.inv||{},desc:d.desc||{},hint:d.hint||{}};
    if(ME.role==="mj"){   // complète les descriptions manquantes (objets pris avec une ancienne version)
      const miss={};
      Object.values(ST.inv).flat().forEach(n=>{{const sp=defOf(n);if(sp&&sp.pd&&ST.desc[n]!==sp.pd)miss[n]=sp.pd}});
      if(Object.keys(miss).length)setDoc(stateRef,{desc:miss},{merge:true}).catch(()=>{});
      const mh={};Object.values(ST.inv).flat().forEach(n=>{const sp=defOf(n);if(sp&&sp.h&&ST.hint[n]!==sp.h)mh[n]=sp.h});
      if(Object.keys(mh).length)setDoc(stateRef,{hint:mh},{merge:true}).catch(()=>{});
      const seed={};SC().CHARACTERS.forEach(c=>{if(c.start?.length&&!(c.id in ST.inv))seed[c.id]=c.start.map(s=>s.name)});   // objets de départ
      if(Object.keys(seed).length)setDoc(stateRef,{inv:seed},{merge:true}).catch(()=>{});
      const fix={};SC().CHARACTERS.forEach(c=>(c.start||[]).forEach(s=>{if(!s.empty)return;   // objet qui se vide quand la compétence liée est épuisée
        const full=used(c.id,s.empty.si)<c.skills[s.empty.si].max,want=full?s.name:s.empty.name,other=full?s.empty.name:s.name;
        Object.entries(ST.inv).forEach(([k,a])=>{const cur=fix[k]||a;if(cur.includes(other))fix[k]=cur.map(n=>n===other?want:n)})}));
      if(Object.keys(fix).length)setDoc(stateRef,{inv:fix},{merge:true}).catch(()=>{});
    }
    draw();
  },e=>{console.error(e);toast("Base de données inaccessible. Vérifie les règles Firestore.")});
  if(ME.role==="player"){
    document.addEventListener("visibilitychange",async()=>{
      if(document.visibilityState!=="visible")return;
      try{const s=await getDocs(query(noticeCol,where("to","==",ME.cid)));
        NOTICES=s.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>ms(b)-ms(a));draw();watchDue();if(NOTICES.some(n=>!waiting(n)))window.scrollTo(0,0)}catch(e){}
    });
    let firstN=true;
    onSnapshot(query(noticeCol,where("to","==",ME.cid)),snap=>{
      snap.docChanges().forEach(ch=>{if(!firstN&&ch.type==="added"&&!ch.doc.metadata.hasPendingWrites&&!waiting(ch.doc.data()))toast(ch.doc.data().text,null,true)});
      firstN=false;
      NOTICES=snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>ms(b)-ms(a));draw();watchDue();
    },e=>console.error(e));
  }
  const q=ME.role==="mj"?query(logCol,orderBy("t","desc"),limit(400)):query(logCol,where("cid","==",ME.cid));
  const prev={};let first=true;
  onSnapshot(q,snap=>{
    snap.docChanges().forEach(ch=>{
      const l={id:ch.doc.id,...ch.doc.data()};
      if(first||ch.doc.metadata.hasPendingWrites){prev[l.id]=l.status;return}
      if(ME.role==="mj"&&ch.type==="added"&&l.kind==="alert")toast(l.text,"history",true);
      if(ME.role==="mj"&&ch.type==="added"&&l.kind==="req"&&l.status==="pending")toast(`À traiter : ${pname(l.cid)} · ${l.skill||"demande"}`,"inbox",true);
      prev[l.id]=l.status;
    });
    first=false;
    LOG=snap.docs.map(d=>({id:d.id,...d.data()})).sort((a,b)=>ms(b)-ms(a));
    updateTitle();draw();
  },e=>{console.error(e);toast("Historique inaccessible. Vérifie les règles Firestore.")});
}

/* ---------- VUES COMMUNES ---------- */
function topbar(title,back){return `<div class="top"><button class="back" data-act="go" data-v="${back}" aria-label="Retour">‹</button><h2>${esc(title)}</h2></div>`}
function skillCard(c,editable){
  return `<div class="card"><h3>Compétences</h3>`+c.skills.map((s,i)=>{
    const u=used(c.id,i),left=s.max-u;
    let ctl="";
    if(s.max&&editable)ctl=`<div class="pips">${Array.from({length:s.max},(_,j)=>`<button class="pip ${j<u?"used":""}" data-act="pip" data-i="${i}" data-j="${j}" aria-label="Usage ${j+1}">${j<u?"":"●"}</button>`).join("")}</div>`;
    if(!editable&&s.mode!=="voice"){
      const act=s.mode==="direct"?"usenow":s.mode==="call"?"callnow":"use",lab=s.mode==="call"?"Appeler le MJ":"Utiliser";
      ctl=s.max
        ?`<div class="pips">${Array.from({length:s.max},(_,j)=>`<span class="pip ${j<u?"used":""}">${j<u?"":"●"}</span>`).join("")}<button class="use" data-act="${act}" data-i="${i}" ${left<=0?"disabled":""}>${lab}</button></div>`
        :`<div class="pips"><button class="use" data-act="${act}" data-i="${i}">Demander au MJ</button></div>`;
    }
    if(!editable&&s.mode==="voice"&&s.max)ctl=`<div class="pips">${Array.from({length:s.max},(_,j)=>`<span class="pip ${j<u?"used":""}">${j<u?"":"●"}</span>`).join("")}</div>`;
    return `<div class="skill"><div class="sk-head"><span class="sk-name">${esc(s.n)}</span><span class="count">${s.max?`${left}/${s.max}`:"Passif"}</span></div><div class="sk-desc">${esc(s.d)}</div>${ctl}</div>`}).join("")+`</div>`;
}
function infoCards(c){
  return `<div class="card win"><h3>Conditions de victoire</h3><ol>${c.win.map(w=>`<li>${esc(w)}</li>`).join("")}</ol>${c.twist?`<div class="twist">${esc(c.twist)}</div>`:""}</div>
  <details class="more"><summary>Histoire</summary><div class="body"><p>${esc(c.story)}</p>${c.seen?`<p><b>Vu dans la chapelle :</b> ${esc(c.seen)}</p>`:""}</div></details>
  <details class="more"><summary>Affinités et relations</summary><div class="body"><ul>${c.rel.map(r=>`<li>${esc(r)}</li>`).join("")}</ul></div></details>`;
}
function invCard(cid,editable){
  const inv=invOf(cid);
  return `<div class="card"><h3>Inventaire</h3><div class="inv">${inv.length?inv.map((n,i)=>editable?`<button data-act="inv" data-i="${i}">– ${esc(n)}</button>`:`<button data-act="iteminfo" data-i="${i}">– ${esc(n)}</button>`).join(""):`<div class="none">-</div>`}</div></div>`;
}
function reqLines(l){
  const bits=[];
  if(tnames(l))bits.push("→ "+tnames(l));
  if(l.place)bits.push(zname(l.place));
  return `<span>${esc(pname(l.cid))} · ${esc(l.skill||"Demande libre")}</span>`+(bits.length?`<small>${esc(bits.join(" · "))}</small>`:"")+(l.note&&!(l.auto&&ME.role==="player")?`<small>« ${esc(l.note)} »</small>`:"");
}
const STAT={pending:"En attente",done:"Traité",refused:"Refusé"};

/* ---------- VUE JOUEUR ---------- */
const shownNotices=()=>NOTICES.filter(n=>!waiting(n));
const noticesHtml=()=>shownNotices().length?`<div class="alertbox">${shownNotices().map(n=>`<div class="al"><span>${esc(n.text)}</span><button class="vu" data-act="dismiss" data-v="${n.id}">Vu</button></div>`).join("")}</div>`:"";
function drawPlayer(){
  const c=ME.data,mine=LOG.filter(l=>l.kind==="req");
  $("main").innerHTML=`<div class="top"><h2>${esc(c.name)}</h2></div>
  <div class="eyebrow">${esc(c.role)}</div>
  ${noticesHtml()}${invCard(c.id,false)}${skillCard(c,false)}
  <button class="big z" data-act="use" data-i="-1"><b>Autre demande au MJ</b><span>Une action qui n'est pas une compétence</span></button>
  <div class="sec">Mes demandes</div>
  <div class="list">${mine.length?mine.map(l=>{const st=waiting(l)?"pending":l.status;return `<div class="req ${st}"><time>${when(l)}</time><div class="b">${reqLines(l)}${waiting(l)?`<small>Réponse à ${hhmm(l.due)}</small>`:l.reply?`<small class="rep">${l.due?"Réponse":"MJ"} : ${esc(l.reply)}</small>`:""}</div><span class="chip ${st}">${STAT[st]||""}</span></div>`}).join(""):`<div class="empty">Aucune demande pour l'instant.</div>`}</div>
  ${infoCards(c)}
  <button class="small" data-act="logout">Changer de code · ${VERSION}</button>`;
}

/* ---------- VUE MJ ---------- */
function drawMJ(){
  const SCN=SC(),n=pending().length;let h="";if(view.s==="inbox")pending().forEach(l=>SEEN.add(l.id));
  if(view.s==="home"){
    h=`<div class="home"><div><div class="eyebrow">Réveillon · Carnet du MJ</div><h1>Murder Party 2026</h1><p>Toi seul vois cet écran.</p></div>
      <button class="big ${n?"alert":""}" data-act="go" data-v="inbox"><b>À traiter ${n?`<span class="cnt">${n}</span>`:""}</b><span>${n?`${n} demande${n>1?"s":""} de joueurs en attente`:"Aucune demande en attente"}</span></button>
      <button class="big" data-act="go" data-v="chars"><b>Personnages</b><span>${SCN.CHARACTERS.length} fiches · inventaire et compétences</span></button>
      <button class="big z" data-act="go" data-v="zones"><b>Zones</b><span>${SCN.ZONES.length} salles · objets et points d'observation</span></button>
      <div class="pair"><button class="big z" data-act="go" data-v="history"><b>Historique</b><span>${LOG.length} événements</span></button><button class="big z" data-act="go" data-v="memo"><b>Mémo</b><span>Visites, indices, verres</span></button></div>
      ${UNDO.length?`<button class="big undo" data-act="undo"><b>↩ Annuler</b><span>${esc(UNDO[UNDO.length-1].label)}</span></button>`:""}
      <button class="small" data-act="reset">Remettre la partie à zéro</button><button class="small" data-act="logout">Changer de code · ${VERSION}</button></div>`;
  }else if(view.s==="memo"){
    h=topbar("Mémo MJ","home")+`<div class="memo"><p>${esc(SCN.MEMO.intro)}</p>`+SCN.MEMO.blocks.map(b=>`<h3>${esc(b[0])}</h3><p>${esc(b[1])}</p>`).join("")+`</div>`;
  }else if(view.s==="inbox"){
    const pend=pending(),done=LOG.filter(l=>l.kind==="req"&&l.status!=="pending");
    h=topbar("À traiter","home")+(pend.length?`<div class="list">`+pend.map(reqRow).join("")+`</div>`:`<div class="empty">Rien à traiter.</div>`)+(done.length?`<div class="sec">Déjà traitées</div><div class="list">`+done.map(reqRow).join("")+`</div>`:"");
  }else if(view.s==="history"){
    h=topbar("Historique","home")+`<div class="pair"><button class="btn" data-act="copy">Copier</button><button class="btn" data-act="download">Télécharger .txt</button></div>`+(LOG.length?`<div class="list">`+LOG.map(l=>l.kind==="req"?reqRow(l):`<div class="req mj"><time>${when(l)}</time><div class="b"><span>${esc(l.text)}</span></div></div>`).join("")+`</div>`:`<div class="empty">Rien pour l'instant.</div>`);
  }else if(view.s==="chars"){
    h=topbar("Personnages","home")+`<div class="grid">`+SCN.CHARACTERS.map(c=>{
      const left=c.skills.reduce((a,s,i)=>a+(s.max?s.max-used(c.id,i):0),0),tot=c.skills.reduce((a,s)=>a+s.max,0);
      return `<button class="tile" data-act="char" data-v="${c.id}"><b>${esc(c.tile)}</b><small>${esc(c.role)}<br>Usages : ${left}/${tot}</small></button>`}).join("")+`</div>`;
  }else if(view.s==="char"){
    const c=char(view.id);
    h=topbar(c.name,"chars")+`<div class="eyebrow">${esc(c.role)}${c.secret?` · <span class="secret">${esc(c.secret)}</span>`:""}</div>${invCard(c.id,true)}${skillCard(c,true)}${infoCards(c)}`;
  }else if(view.s==="zones"){
    h=topbar("Zones","home")+`<div class="list">`+SCN.ZONES.map(z=>{
      const todo=z.spots.filter(s=>s.k==="obj"&&!ST.items[s.id]).length;
      return `<button class="row" data-act="zone" data-v="${z.id}"><span class="n">${esc(z.name)}<small>${esc(z.sub)} · ${todo?`${todo} objet${todo>1?"s":""} restant${todo>1?"s":""}`:`${z.spots.length} lieux`}</small></span><span class="chev">›</span></button>`}).join("")+`</div>`;
  }else if(view.s==="zone"){
    const z=zone(view.id),obs=z.spots.filter(s=>s.k==="obs"),obj=z.spots.filter(s=>s.k==="obj");
    h=topbar(z.name,"zones")+`<div class="note"><i>${esc(z.intro)}</i>${z.flair?`<span class="fl">Flair Nocturne (Élisa) : ${esc(z.flair)}</span>`:""}</div>`;
    if(obj.length)h+=`<div class="sec">Objets</div><div class="list">`+obj.map(spotRow).join("")+`</div>`;
    if(obs.length)h+=`<div class="sec">À observer</div><div class="list">`+obs.map(spotRow).join("")+`</div>`;
  }
  $("main").innerHTML=h;
}
function reqRow(l){
  return `<button class="req ${l.status}" data-act="req" data-v="${l.id}"><time>${when(l)}</time><div class="b">${reqLines(l)}${l.reply?`<small class="rep">${repLabel(l)} : ${esc(l.reply)}</small>`:""}</div><span class="chip ${l.status}">${STAT[l.status]||""}</span></button>`;
}
function spotRow(s){
  const st=ST.items[s.id];let cls="spot",sub=s.k==="obj"?`<small>${esc(s.place)}</small>`:"";
  if(st&&st.s==="taken"){cls+=" gone taken";sub=`<small class="st">Ramassé par ${esc(pname(st.by))}</small>`}
  if(st&&st.s==="destroyed"){cls+=" gone dead";sub=`<small class="st">Détruit</small>`}
  return `<button class="${cls}" data-act="spot" data-v="${s.id}"><span class="badge ${s.k}">${s.k==="obs"?"Observer":"Objet"}</span><span class="t"><span class="nm">${esc(label(s))}</span>${sub}</span><span class="chev">›</span></button>`;
}
function testsHtml(s){
  if(!s.tests&&!s.imp)return"";
  return `<div class="tests">`+(s.tests||[]).map(t=>`<div><b>${esc(t[0])} :</b> ${esc(t[1])}</div>`).join("")+(s.imp?`<div class="imp"><b>Impact narratif :</b> ${esc(s.imp)}</div>`:"")+`</div>`;
}

/* ---------- FEUILLES (fenêtres du bas) ---------- */
function drawSheet(){
  if(!sheet){$("sheet").innerHTML="";return}
  let b="";
  const s=sheet.id&&ME.role==="mj"&&sheet.t!=="req"?spot(sheet.id):null;
  const who=(act)=>`<div class="who">${ROSTER.players.map(p=>`<button class="btn" data-act="${act}" data-v="${p.id}">${esc(p.tile)}</button>`).join("")}</div>`;
  if(sheet.t==="obs")b=`<div class="eyebrow">Observation</div><h3>${esc(s.place)}</h3><p>${esc(s.d)}</p>${testsHtml(s)}<div class="btns"><button class="btn go" data-act="close">Fermer</button></div>`;
  if(sheet.t==="obj")b=`<div class="eyebrow">Objet · ${esc(s.place)}</div><h3>${esc(s.name)}</h3><p>${esc(s.d)}</p>${testsHtml(s)}<div class="btns"><button class="btn no" data-act="ask" data-v="destroy">Détruire</button><button class="btn go" data-act="ask" data-v="pick">Ramasser</button></div><button class="btn ghost" data-act="close">Annuler</button>`;
  if(sheet.t==="pick")b=`<div class="eyebrow">Qui ramasse ?</div><h3>${esc(s.name)}</h3>${who("who")}<button class="btn ghost" data-act="close">Annuler</button>`;
  if(sheet.t==="destroy")b=`<div class="eyebrow">Confirmation</div><h3>Détruire « ${esc(s.name)} » ?</h3><p>L'objet disparaît de la partie.</p><div class="btns"><button class="btn ghost" data-act="close">Non</button><button class="btn no" data-act="confirm" data-v="destroy">Oui, détruire</button></div>`;
  if(sheet.t==="done"){const st=ST.items[s.id];b=`<div class="eyebrow">Objet · ${esc(s.place)}</div><h3>${esc(s.name)}</h3><p><b>${st?.s==="taken"?"Ramassé par "+esc(pname(st.by))+".":"Détruit."}</b></p><p>${esc(s.d)}</p>${testsHtml(s)}<div class="btns"><button class="btn" data-act="restore">Remettre en place</button><button class="btn go" data-act="close">Fermer</button></div>`}
  if(sheet.t==="iteminfo"){const n=invOf(sheet.cid)[sheet.i];b=`<div class="eyebrow">Objet</div><h3>${esc(n)}</h3><p>${esc(ST.desc[n]||"Pas de description.")}</p><div class="btns"><button class="btn go" data-act="close">Fermer</button></div>`}
  if(sheet.t==="inv"){const n=invOf(sheet.cid)[sheet.i],sp=defOf(n);b=`<div class="eyebrow">Inventaire de ${esc(pname(sheet.cid))}</div><h3>${esc(n)}</h3>${sp?`<p>${esc(sp.d||sp.pd)}</p>`:""}<div class="btns"><button class="btn" data-act="askgive">Donner à…</button><button class="btn no" data-act="invdrop">Détruire</button></div><button class="btn ghost" data-act="close">Fermer</button>`}
  if(sheet.t==="give"){const n=invOf(sheet.cid)[sheet.i];b=`<div class="eyebrow">Donner « ${esc(n)} » à</div>${who("giveto")}<button class="btn ghost" data-act="close">Annuler</button>`}
  if(sheet.t==="reset")b=`<div class="eyebrow">Confirmation</div><h3>Tout remettre à zéro ?</h3><p>Objets, inventaires, usages de compétences et historique sont effacés pour tout le monde.</p><div class="btns"><button class="btn ghost" data-act="close">Non</button><button class="btn no" data-act="reset2">Oui, continuer</button></div><button class="btn ghost" data-act="copy">Copier l'historique avant</button>`;
  if(sheet.t==="reset2")b=`<div class="eyebrow">Dernière vérification</div><h3>Écris EFFACER pour confirmer</h3><p>Impossible à annuler.</p><div class="field"><input id="f-reset" autocapitalize="characters" autocomplete="off" placeholder="EFFACER"></div><div class="btns"><button class="btn ghost" data-act="close">Annuler</button><button class="btn no" data-act="confirm" data-v="reset">Tout effacer</button></div>`;
  if(sheet.t==="req"){
    const l=LOG.find(x=>x.id===sheet.id);
    if(!l){sheet=null;return drawSheet()}
    b=`<div class="eyebrow">${when(l)} · ${esc(STAT[l.status]||"")}</div><h3>${esc(pname(l.cid))}</h3><div class="req" style="border:0;padding:0;background:none"><div class="b">${reqLines(l)}</div></div>`+
      (l.status==="pending"?`<div class="field"><label for="f-reply">Réponse au joueur (facultatif)</label><textarea id="f-reply"></textarea></div><div class="btns"><button class="btn no" data-act="refuse">Refuser</button><button class="btn go" data-act="accept">Traité</button></div><button class="btn ghost" data-act="close">Plus tard</button>`
      :`${l.reply?`<p>${repLabel(l)} : ${esc(l.reply)}</p>`:""}<div class="btns"><button class="btn go" data-act="close">Fermer</button></div>`);
  }
  if(sheet.t==="use"){
    const sk=sheet.i>=0?ME.data.skills[sheet.i]:null;
    const opts=ROSTER.players.filter(p=>p.id!==ME.cid).map(p=>`<option value="${p.id}">${esc(p.tile)}</option>`).join("");
    const zs=ROSTER.zones.filter(z=>z.id!=="z1").map(z=>`<option value="${z.id}">${esc(z.name)}</option>`).join("");
    const F=sk?.fields||["target","place","note"],R=new Set(sk?.required||[]),none=k=>R.has(k)?"Choisis…":(k==="place"?"Grande salle (par défaut)":"Aucun");
    const stealForm=sk?.mode==="steal"
      ?`<div class="field"><label for="f-target">Joueur visé</label><select id="f-target"><option value="">Choisis…</option>${opts}</select></div>
      <div class="field"><label for="f-kind">Action</label><select id="f-kind"><option value="steal">Lui subtiliser un objet</option><option value="plant">Lui glisser un objet à moi</option></select></div>
      <div id="f-items"></div>`:"";
    const fields=stealForm||
      (sk?.pick?`<div class="field"><span>${esc(sk.targetLabel)} (<b id="pick-n">0</b>/${sk.pick.n})</span><div class="who">${ROSTER.players.filter(p=>p.id!==ME.cid).map(p=>`<button class="btn" type="button" data-act="pickp" data-v="${p.id}" aria-pressed="false">${esc(p.tile)}</button>`).join("")}</div>${groups(sheet.i).length?`<span>Déjà testés : ${esc([...new Set(groups(sheet.i).flat())].map(pname).join(", "))}. Tu ne peux en reprendre qu'un.</span>`:""}</div>`:"")+
      (F.includes("target")?`<div class="field"><label for="f-target">${esc(sk?.targetLabel||"Cible (joueur)")}</label><select id="f-target"><option value="">${none("target")}</option>${opts}</select></div>`:"")+
      (F.includes("place")?`<div class="field"><label for="f-place">${esc(sk?.placeLabel||"Salle annexe")}</label><select id="f-place"><option value="">${none("place")}</option>${zs}</select></div>`:"")+
      (F.includes("note")?`<div class="field"><label for="f-note">${esc(sk?.noteLabel||"Précisions")}</label><textarea id="f-note"></textarea></div>`:"");
    b=`<div class="eyebrow">${sk?"Compétence":"Demande"}</div><h3>${esc(sk?sk.n:"Autre demande au MJ")}</h3>${sk?`<p>${esc(sk.d)}</p>`:""}
      ${fields}
      ${sk&&sk.max?`<p style="font-size:14px;color:var(--muted)">Cet usage sera décompté tout de suite.${sk.pick?` La réponse arrivera dans ${sk.pick.delay} minutes.`:""}</p>`:""}
      <div class="btns"><button class="btn ghost" data-act="close">Annuler</button><button class="btn go" data-act="send">${sk?.pick?"Utiliser":"Envoyer au MJ"}</button></div>`;
  }
  $("sheet").innerHTML=`<div class="scrim" data-scrim><div class="sheet" role="dialog">${b}</div></div>`;
  if(sheet.t==="use"&&sheet.i>=0&&ME.data.skills[sheet.i].mode==="steal")refreshItems();
}
function openSheet(s){sheet=s;drawSheet()}
function closeSheet(){sheet=null;drawSheet()}

/* ---------- AFFICHAGE ---------- */
function draw(){
  if(!ME)return;
  ME.role==="mj"?drawMJ():drawPlayer();
}
function drawLogin(msg){
  const warn=CONFIGURED?"":`<div class="warn">La base de données n'est pas encore configurée (fichier config.js). Les codes fonctionnent, mais rien ne sera synchronisé.</div>`;
  $("main").innerHTML=`<form class="login" id="login" autocomplete="off"><div><div class="eyebrow">Réveillon 2026</div><h1>Murder Party</h1></div><p>Entre ton code personnel pour ouvrir ta fiche.</p>${warn}
    <input id="code" type="text" inputmode="text" autocapitalize="characters" autocorrect="off" spellcheck="false" placeholder="CODE" aria-label="Code personnel"><div class="err" id="err" role="alert">${esc(msg||"")}</div>
    <button class="btn go" type="submit">Entrer</button></form>`;
  $("login").addEventListener("submit",async e=>{
    e.preventDefault();unlockAudio();
    const btn=e.target.querySelector("button");btn.disabled=true;btn.textContent="Vérification…";
    const r=await tryLogin($("code").value);
    if(!r){drawLogin("Code inconnu. Vérifie-le et réessaie.");return}
    start(r);
  });
}
/* MJ : écran maintenu allumé + bip répété tant qu'une demande n'a pas été ouverte */
let WL=null;
async function holdScreen(){
  try{if("wakeLock" in navigator&&!WL&&document.visibilityState==="visible"){WL=await navigator.wakeLock.request("screen");WL.addEventListener("release",()=>{WL=null})}}catch(e){WL=null}
}
function mjKeepAlive(){
  holdScreen();
  document.addEventListener("visibilitychange",()=>{if(document.visibilityState==="visible")holdScreen()});
  document.addEventListener("click",holdScreen);
  setInterval(()=>{
    const n=pending().filter(l=>!SEEN.has(l.id)).length;
    if(n)toast(`À traiter : ${n} demande${n>1?"s":""} en attente`,"inbox",true);
  },12000);
}
function start(r){
  ME=r;try{localStorage.setItem("mp-code",r.code)}catch(e){}
  view={s:"home"};
  if(r.role==="mj")mjKeepAlive();
  if(CONFIGURED){listen()}
  draw();updateTitle();
}
function logout(){try{localStorage.removeItem("mp-code")}catch(e){}location.reload()}

/* ---------- ACTIONS ---------- */
document.addEventListener("change",e=>{
  if((e.target.id==="f-kind"||e.target.id==="f-target")&&sheet?.t==="use")refreshItems();
});
document.addEventListener("click",e=>{
  unlockAudio();
  if(e.target.id==="toast"){$("toast").hidden=true;if(toastTarget&&ME?.role==="mj"){view={s:toastTarget};draw();closeSheet()}return}
  const sc=e.target.closest("[data-scrim]"),bt=e.target.closest("button[data-act]");
  if(!bt){if(sc&&e.target===sc)closeSheet();return}
  const a=bt.dataset.act,v=bt.dataset.v,i=bt.dataset.i;
  switch(a){
    case "go":view={s:v};draw();window.scrollTo(0,0);break;
    case "char":view={s:"char",id:v};draw();window.scrollTo(0,0);break;
    case "zone":view={s:"zone",id:v};draw();window.scrollTo(0,0);break;
    case "pip":{const k=+i,j=+bt.dataset.j,u=used(view.id,k);setUsed(view.id,k,j<u?j:j+1);break}
    case "spot":{const s=spot(v);openSheet(s.k==="obs"?{t:"obs",id:s.id}:(ST.items[s.id]?{t:"done",id:s.id}:{t:"obj",id:s.id}));break}
    case "ask":openSheet({t:v==="pick"?"pick":"destroy",id:sheet.id});break;
    case "who":pickItem(sheet.id,v);closeSheet();break;
    case "confirm":if(v==="destroy")destroyItem(sheet.id);else{if(($("f-reset")?.value||"").trim().toUpperCase()!=="EFFACER"){toast("Écris EFFACER pour confirmer.");break}resetAll();view={s:"home"};draw()}closeSheet();break;
    case "undo":undoLast();break;
    case "copy":exportHist("copy");break;
    case "download":exportHist("download");break;
    case "reset2":openSheet({t:"reset2"});break;
    case "restore":restoreItem(sheet.id);closeSheet();break;
    case "inv":openSheet({t:"inv",cid:view.id,i:+i});break;
    case "iteminfo":openSheet({t:"iteminfo",cid:ME.cid,i:+i});break;
    case "invdrop":dropInv(sheet.cid,sheet.i);closeSheet();break;
    case "askgive":openSheet({t:"give",cid:sheet.cid,i:sheet.i});break;
    case "giveto":if(v!==sheet.cid)giveInv(sheet.cid,sheet.i,v);closeSheet();break;
    case "reset":openSheet({t:"reset"});break;
    case "req":SEEN.add(v);openSheet({t:"req",id:v});break;
    case "accept":answerReq(sheet.id,"done",$("f-reply").value.trim());closeSheet();break;
    case "refuse":answerReq(sheet.id,"refused",$("f-reply").value.trim());closeSheet();break;
    case "use":openSheet({t:"use",i:+i});break;
    case "pickp":{const n=ME.data.skills[sheet.i].pick.n,p=sheet.picked=sheet.picked||[],at=p.indexOf(v);
      if(at>-1)p.splice(at,1);else if(p.length>=n){toast(`Tu as déjà choisi ${n} joueurs : touches-en un pour l'enlever.`);break}
      else if(blocked(sheet.i,p,v)){toast("Tu ne peux reprendre qu'un seul joueur déjà testé.");break}else p.push(v);
      bt.setAttribute("aria-pressed",at<0);$("pick-n").textContent=p.length;
      document.querySelectorAll('[data-act="pickp"]').forEach(x=>{x.disabled=blocked(sheet.i,p,x.dataset.v)});break}
    case "usenow":{
      const k=+i,sk=ME.data.skills[k];
      if(!CONFIGURED){toast("Base de données non configurée.");break}
      if(used(ME.cid,k)>=sk.max){toast("Plus d'usage disponible.");break}
      const b=writeBatch(db);
      b.set(stateRef,{skills:{[skey(ME.cid,k)]:increment(1)}},{merge:true});
      b.set(doc(logCol),{t:serverTimestamp(),kind:"mj",cid:ME.cid,text:`${pname(ME.cid)} utilise ${sk.n} (annoncé à voix haute)`});
      commit(b);toast(`${sk.n} utilisé`);break}
    case "callnow":{
      const k=+i,sk=ME.data.skills[k];
      if(!CONFIGURED){toast("Base de données non configurée.");break}
      if(used(ME.cid,k)>=sk.max){toast("Plus d'usage disponible.");break}
      sendRequest({si:k,auto:true,target:"",place:"",note:sk.callNote||"Veut te voir en privé pour utiliser cette compétence : viens l'assister."});
      toast("Le MJ est prévenu, il vient te voir");break}
    case "send":{const v=id=>($(id)?.value||"").trim(),f={si:sheet.i,target:v("f-target"),place:v("f-place"),note:v("f-note")};
      const sk=f.si>=0?ME.data.skills[f.si]:null;
      const miss=(sk?.required||[]).find(k=>!f[k]);
      if(miss){toast({target:"Choisis un joueur.",place:"Choisis une salle.",note:"Écris ta précision."}[miss]);break}
      if(sk?.mode==="steal"){
        if(!CONFIGURED){toast("Base de données non configurée.");break}
        if(used(ME.cid,f.si)>=sk.max){toast("Plus d'usage disponible.");closeSheet();break}
        const kind=$("f-kind").value;
        if(!$("f-item")){toast(kind==="steal"?"Ce joueur n'a aucun objet sur lui.":"Tu n'as aucun objet à glisser.");break}   // vol / dépôt : jamais de demande au MJ
        const idx=$("f-item").value;
        if(idx===""){toast("Choisis un objet.");break}
        swapItem(kind,f.target,sheet.names[+idx],f.si);closeSheet();break;
      }
      if(sk&&sk.max&&used(ME.cid,f.si)>=sk.max){toast("Plus d'usage disponible.");closeSheet();break}
      if(!CONFIGURED){toast("Base de données non configurée.");break}
      if(sk?.pick){const p=[...(sheet.picked||[])].sort();   // réponse automatique différée sur un groupe
        if(p.length!==sk.pick.n){toast(`Choisis ${sk.pick.n} joueurs.`);break}
        f.targets=p;f.reply=sk.pick.table[p.join(",")]?sk.pick.yes:sk.pick.no;f.due=Date.now()+sk.pick.delay*60000;sendRequest(f);closeSheet();toast(`Réactif versé : réponse à ${hhmm(f.due)}.`);break}
      if(sk?.answers){f.reply=sk.answers[f.target]||"Ton frère ne t'en avait jamais parlé.";sendRequest(f);closeSheet();toast(`${pname(f.target)} : ${f.reply}`);break}
      sendRequest(f);closeSheet();toast("Demande envoyée au MJ");break}
    case "dismiss":deleteDoc(doc(db,"notices",v)).catch(fail);break;
    case "logout":logout();break;
    case "close":closeSheet();break;
  }
});

/* ---------- DÉMARRAGE ---------- */
(async()=>{
  if(CONFIGURED){
    const app=initializeApp(firebaseConfig);db=getFirestore(app);
    stateRef=doc(db,"game","state");logCol=collection(db,"log");noticeCol=collection(db,"notices");
  }
  try{ROSTER=await (await fetch("data/roster.json",{cache:"no-cache"})).json()}
  catch(e){$("main").innerHTML=`<div class="warn">Impossible de charger les données du jeu.</div>`;return}
  let saved=null;try{saved=localStorage.getItem("mp-code")}catch(e){}
  if(saved){const r=await tryLogin(saved);if(r){start(r);return}}
  drawLogin();
})();
