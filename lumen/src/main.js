import Dexie from 'dexie';
import '@fontsource/fredoka/400.css';
import '@fontsource/fredoka/500.css';
import '@fontsource/fredoka/600.css';
import '@fontsource/fredoka/700.css';
import '@fontsource/nunito/400.css';
import '@fontsource/nunito/600.css';
import '@fontsource/nunito/700.css';
import './style.css';
import {readFile,parseText,readNotesFile} from './importer.js';
import {initMusic} from './music.js';

const $=s=>document.querySelector(s);
const LIBS={fflate:()=>import('fflate'),zstd:()=>import('fzstd'),
  pdf:async()=>{const [pdf,{default:worker}]=await Promise.all([import('pdfjs-dist/legacy/build/pdf.min.mjs'),import('pdfjs-dist/legacy/build/pdf.worker.min.mjs?url')]);pdf.GlobalWorkerOptions.workerSrc=worker;return pdf},
  sql:async()=>{const [{default:init},{default:wasm}]=await Promise.all([import('sql.js'),import('sql.js/dist/sql-wasm-browser.wasm?url')]);return init({locateFile:()=>wasm})}};
const app=$('#app');
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt=s=>esc(s).replace(/\*\*(.+?)\*\*/g,'<strong>$1</strong>').replace(/\*(.+?)\*/g,'<em>$1</em>').replace(/`(.+?)`/g,'<code>$1</code>').replace(/\n/g,'<br>');
const MIN=6e4,DAY=864e5,NEW_PER_DAY=20,STEPS=[1,10],RSTEPS=[10],LS='lumen.v1';
const COLORS=['#86aee0','#94bd7d','#e0685f','#d9a24a','#c49bd6','#7cc4bf'];
const uid=()=>Math.random().toString(36).slice(2,9)+Date.now().toString(36).slice(-5);
const pad=n=>String(n).padStart(2,'0');
const dayKey=(t=Date.now())=>{const d=new Date(t);return d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate())};
const sod=()=>{const d=new Date();d.setHours(0,0,0,0);return +d};
const eod=()=>sod()+DAY-1;

const freshStats=()=>({days:{},right:{},newToday:{date:'',by:{}},revToday:{date:'',by:{}},seeded:false});
let decks=[],cards=[],stats=freshStats();
let sample=false,view={name:'home'},undo=[];

/* ---------- storage: IndexedDB on this device, optional Supabase backup ---------- */
const idb=new Dexie('lumen');
idb.version(1).stores({decks:'id,dirty',cards:'id,deck,dirty',meta:'k'});
const HOME=location.origin+import.meta.env.BASE_URL;
const SB_URL=import.meta.env.VITE_SUPABASE_URL,SB_KEY=import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY||import.meta.env.VITE_SUPABASE_ANON_KEY;
const strip=o=>{const {dirty,...r}=o;return r};
const store={mode:'device',sb:null,user:null,pending:0,state:'off',t:null,syncing:null,persisted:false,
  async init(){
    try{
      const [ds,cs,st]=await Promise.all([idb.decks.toArray(),idb.cards.toArray(),idb.meta.get('stats')]);
      decks=ds.filter(d=>!d.deleted).map(strip);cards=cs.filter(c=>!c.deleted).map(strip);
      if(st)stats=Object.assign(stats,st.v);
      if(!ds.length){ // bring over data saved by the old single-page version, if any
        try{const o=JSON.parse(localStorage.getItem(LS)||'null');if(o&&o.decks&&o.decks.length){decks=o.decks;cards=o.cards||[];stats=Object.assign(stats,o.stats||{});decks.forEach(d=>this.put('decks',d));cards.forEach(c=>this.put('cards',c));this.stats()}}catch(e){}
      }
      this.pending=await this.countDirty();
    }catch(e){console.warn('local database unavailable',e);this.failed=true}
    try{if(navigator.storage&&navigator.storage.persist)this.persisted=await navigator.storage.persist()}catch(e){}
  },
  async countDirty(){return (await idb.decks.where('dirty').equals(1).count())+(await idb.cards.where('dirty').equals(1).count())+((await idb.meta.get('stats'))?.dirty?1:0)},
  put(kind,o){o.updated=Date.now();idb[kind].put({...o,dirty:1}).then(()=>this.changed()).catch(e=>{console.warn(e);toast('Could not save a change on this device.')})},
  putMany(kind,list){const t=Date.now();list.forEach(o=>o.updated=t);idb[kind].bulkPut(list.map(o=>({...o,dirty:1}))).then(()=>this.changed()).catch(e=>{console.warn(e);toast('Could not save the imported cards on this device.')})},
  del(kind,id){idb[kind].put({id,deleted:1,updated:Date.now(),dirty:1}).then(()=>this.changed())},
  stats(){stats.updated=Date.now();idb.meta.put({k:'stats',v:JSON.parse(JSON.stringify(stats)),dirty:1}).then(()=>this.changed())},
  async changed(){this.pending=await this.countDirty();syncBadge();clearTimeout(this.t);if(this.sb)this.t=setTimeout(()=>this.sync(),2000)},

  /* ----- cloud backup ----- */
  providers:null,
  async auth(){
    const {createClient}=await import('@supabase/supabase-js');
    this.sb=createClient(SB_URL,SB_KEY,{auth:{persistSession:true,autoRefreshToken:true,detectSessionInUrl:true}});
    fetch(`${SB_URL}/auth/v1/settings`,{headers:{apikey:SB_KEY}}).then(r=>r.json()).then(j=>{this.providers=j.external||null}).catch(()=>{});
    this.sb.auth.onAuthStateChange((_e,session)=>{const u=session?.user||null;
      if(u&&view.name==='login'){setTimeout(()=>enter(session));return}
      if(u&&this.user&&u.id!==this.user.id)this.switchUser(u);if(u)this.user=u;syncBadge()});
    const {data:{session}}=await this.sb.auth.getSession();
    return session;
  },
  async guest(){
    const r=await this.sb.auth.signInAnonymously();if(r.error)throw r.error;
    try{await idb.meta.put({k:'guest',v:1})}catch(e){}
    return r.data.session;
  },
  async start(session){
    try{
      const last=(await idb.meta.get('uid'))?.v;this.user=session.user;
      if(last&&last!==this.user.id)await this.markAllDirty();
      await idb.meta.put({k:'uid',v:this.user.id});
      if(view.name==='home')home();
      addEventListener('online',()=>this.sync());
      document.addEventListener('visibilitychange',()=>{if(document.visibilityState==='hidden')this.sync()});
      setInterval(()=>this.sync(),60000);
      await this.sync();
    }catch(e){console.warn('backup unavailable',e);this.state='error';syncBadge()}
  },
  async switchUser(u){await idb.meta.put({k:'uid',v:u.id});await this.markAllDirty();this.user=u;this.sync()},
  async markAllDirty(){
    await idb.transaction('rw',idb.decks,idb.cards,idb.meta,async()=>{
      await idb.decks.toCollection().modify({dirty:1});await idb.cards.toCollection().modify({dirty:1});
      const st=await idb.meta.get('stats');if(st)await idb.meta.put({...st,dirty:1});
      await idb.meta.bulkDelete(['pull:decks','pull:cards']);
    });
  },
  sync(){if(!this.sb||!this.user||!navigator.onLine)return Promise.resolve();if(this.syncing)return this.syncing;
    this.state='syncing';syncBadge();
    this.syncing=this._sync().then(()=>{this.state='ok'},e=>{console.warn('sync failed',e);this.state='error'}).finally(async()=>{this.syncing=null;this.pending=await this.countDirty();syncBadge()});
    return this.syncing},
  async _sync(){
    let changed=false;
    for(const kind of ['decks','cards']){
      let data;do{
      const mark=(await idb.meta.get('pull:'+kind))?.v||'1970-01-01T00:00:00Z';
      const res=await this.sb.from(kind).select('id,data,deleted,updated,synced_at').gt('synced_at',mark).order('synced_at').limit(1000);
      if(res.error)throw res.error;data=res.data;
      for(const row of data){
        const local=await idb[kind].get(row.id);
        if(local&&local.updated>=row.updated)continue;
        const rec={...row.data,id:row.id,updated:row.updated};if(row.deleted)rec.deleted=1;
        await idb[kind].put({...rec,dirty:0});applyRemote(kind,rec);changed=true;
      }
      if(data.length)await idb.meta.put({k:'pull:'+kind,v:data[data.length-1].synced_at});
      }while(data.length===1000);
    }
    const {data:srow,error:se}=await this.sb.from('stats').select('data,updated').maybeSingle();if(se)throw se;
    if(srow){const merged=mergeStats(stats,srow.data);const was=JSON.stringify(stats);stats=merged;if(JSON.stringify(stats)!==was){changed=true;const cur=await idb.meta.get('stats');await idb.meta.put({k:'stats',v:JSON.parse(JSON.stringify(stats)),dirty:cur?.dirty||0})}}
    for(const kind of ['decks','cards']){
      const dirty=await idb[kind].where('dirty').equals(1).toArray();
      for(let i=0;i<dirty.length;i+=500){
        const chunk=dirty.slice(i,i+500);
        const rows=chunk.map(r=>{const {id,dirty,deleted,updated,...data}=r;return {user_id:this.user.id,id,data,deleted:!!deleted,updated}});
        const {error}=await this.sb.from(kind).upsert(rows,{onConflict:'user_id,id'});if(error)throw error;
        await idb.transaction('rw',idb[kind],async()=>{for(const r of chunk){const cur=await idb[kind].get(r.id);if(cur&&cur.updated===r.updated)await idb[kind].put({...cur,dirty:0})}});
      }
    }
    const st=await idb.meta.get('stats');
    if(st&&st.dirty){const {error}=await this.sb.from('stats').upsert({user_id:this.user.id,data:st.v,updated:st.v.updated||Date.now()},{onConflict:'user_id'});if(error)throw error;const cur=await idb.meta.get('stats');if(cur&&cur.v.updated===st.v.updated)await idb.meta.put({...cur,dirty:0})}
    if(changed)afterRemote();
  }
};
function mergeStats(a,b){
  const mx=k=>{const o={...(b[k]||{})};for(const [d,v] of Object.entries(a[k]||{}))o[d]=Math.max(v,o[d]||0);return o};
  const newer=(a.updated||0)>=(b.updated||0)?a:b;
  return {...b,...a,days:mx('days'),right:mx('right'),newToday:newer.newToday||a.newToday,revToday:newer.revToday||a.revToday||{date:'',by:{}},seeded:!!(a.seeded||b.seeded),updated:Math.max(a.updated||0,b.updated||0)};
}
function applyRemote(kind,rec){
  if(sample){decks=[];cards=[];sample=false;stats.days={};stats.right={}}
  const list=kind==='decks'?decks:cards,i=list.findIndex(x=>x.id===rec.id);
  if(rec.deleted){if(i>=0)list.splice(i,1);if(view.card&&view.card.id===rec.id){view.card=null;view.shown=false}return}
  if(i>=0)Object.assign(list[i],rec);else list.push(rec);
}
function afterRemote(){if(view.name==='study'&&view.shown)return;render()}

/* ----- backup status, export and import ----- */
function syncText(){
  const p=store.pending;
  if(!store.sb)return store.failed?'This browser is blocking storage, so changes may not be kept.':'Saved on this device. Export a backup now and then so you can restore it.';
  if(store.state==='error')return `Saved on this device. Backup is not reachable right now${p?`, ${p} change${p===1?'':'s'} waiting`:''}.`;
  if(p||store.state==='syncing')return `Backing up${p?` ${p} change${p===1?'':'s'}`:''}…`;
  if(store.user&&store.user.email)return `Backed up to ${store.user.email}.`;
  return 'Backed up. Add your email so you can restore your cards after clearing your browser or on another device.';
}
function syncBadge(){const el=$('#sync');if(el)el.textContent=syncText();const b=$('#acct');if(b)b.textContent=store.user&&store.user.email?'Account':'Add email'}
function exportBackup(){
  const data={app:'flashz',version:1,exported:new Date().toISOString(),decks,cards,stats};
  const url=URL.createObjectURL(new Blob([JSON.stringify(data,null,1)],{type:'application/json'}));
  const a=document.createElement('a');a.href=url;a.download=`flashz-backup-${dayKey()}.json`;document.body.appendChild(a);a.click();a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),2000);toast('Backup saved to your downloads');
}
function importBackup(file){
  const r=new FileReader();
  r.onload=()=>{
    let o;try{o=JSON.parse(r.result)}catch(e){toast('That file is not a Flashz backup.');return}
    if(!o||!['flashz','lumen'].includes(o.app)||!Array.isArray(o.decks)||!Array.isArray(o.cards)){toast('That file is not a Flashz backup.');return}
    if(sample){decks=[];cards=[];sample=false;stats={...freshStats(),seeded:true}}
    let n=0;
    for(const d of o.decks){const cur=decks.find(x=>x.id===d.id);if(!cur){decks.push(d);store.put('decks',d)}else if((d.updated||0)>(cur.updated||0)){Object.assign(cur,d);store.put('decks',cur)}}
    for(const c of o.cards){const cur=cards.find(x=>x.id===c.id);if(!cur){cards.push(c);store.put('cards',c);n++}else if((c.updated||0)>(cur.updated||0)){Object.assign(cur,c);store.put('cards',cur);n++}}
    if(o.stats){stats=mergeStats(stats,o.stats);store.stats()}
    render();toast(`Restored ${o.decks.length} decks and updated ${n} cards`);
  };
  r.readAsText(file);
}
function accountDlg(){
  if(!store.sb){toast('Cloud backup is not set up for this copy of Flashz.');return}
  const email=store.user&&store.user.email;
  if(email){
    const via={google:'Google'}[store.user.app_metadata?.provider];
    dialog(`<h3>Your account</h3><p class="note" style="margin:0">Your cards are backed up to <b>${esc(email)}</b>${via?`, signed in with ${via}`:''}. Sign in the same way on any device to get them back.</p>
      <div class="drow"><button class="btn ghost danger left" type="button" id="so">Sign out of this device</button><button class="btn pri" type="button" data-close>Done</button></div><p class="hint" id="soq"></p>`,()=>{});
    $('#so').onclick=async()=>{const b=$('#so');if(!b.dataset.sure){b.dataset.sure=1;b.textContent='Sign out and clear this device';$('#soq').textContent='Your cards stay in your account. They will be removed from this browser.';return}
      await store.sync();await store.sb.auth.signOut();await idb.delete();location.reload()};
    return;
  }
  dialog(`<h3>Keep your cards safe</h3>
    <p class="note" style="margin:0">Your cards are backed up to an account made for this browser. Add your email to keep that account if you clear your browser, and to use it on other devices.</p>
    <label>Email<input type="email" id="em" autocomplete="email" required placeholder="you@example.com" style="background:var(--bk);border:2px solid var(--line);border-radius:16px;padding:10px 14px;min-height:44px;font-size:16px"></label>
    <div class="drow"><button class="btn ghost left" type="button" id="si">I already have an account</button><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn pri" type="submit">Save my cards</button></div>`,
  ()=>{const v=$('#em').value.trim();if(!v)return false;
    store.sb.auth.updateUser({email:v},{emailRedirectTo:HOME}).then(({error})=>toast(error?error.message:'Check your inbox and tap the link to confirm.'));});
  $('#si').onclick=()=>{const v=$('#em').value.trim();if(!v){toast('Type your email first');return}
    store.sb.auth.signInWithOtp({email:v,options:{emailRedirectTo:HOME,shouldCreateUser:false}}).then(({error})=>{toast(error?error.message:'Check your inbox for a sign-in link.');if(!error)dlg.close()})};
}

/* ---------- sample content, kept in memory until the first change ---------- */
const SAMPLES=[
 ['World capitals',1,[['Australia','Canberra'],['Canada','Ottawa'],['Brazil','Brasília'],['Kenya','Nairobi'],['Vietnam','Hanoi'],['New Zealand','Wellington'],['Morocco','Rabat'],['Peru','Lima'],['Turkey','Ankara']]],
];
function loadSamples(){
  const now=Date.now();
  SAMPLES.forEach(([name,ci,list],di)=>{
    const d={id:uid(),name,color:COLORS[ci],created:now+di};decks.push(d);
    list.forEach(([f,b],i)=>{
      const c={id:uid(),deck:d.id,front:f,back:b,created:now+i,state:'new',due:0,ivl:0,ease:2.5,reps:0,lapses:0,step:0};
      if(i<3&&di<2){c.state='review';c.ivl=3+i;c.reps=2;c.due=sod()-DAY*i}
      cards.push(c);
    });
  });
  for(let i=1;i<200;i++){if(Math.random()<(i<60?.6:.35)){const k=dayKey(now-i*DAY),n=Math.round(Math.random()*45+3);stats.days[k]=n;stats.right[k]=Math.round(n*(.72+Math.random()*.22))}}
  sample=true;
}
function touch(){
  if(!sample)return;sample=false;stats.seeded=true;stats.days={};stats.right={};
  decks.forEach(d=>store.put('decks',d));cards.forEach(c=>store.put('cards',c));store.stats();
}

/* ---------- scheduler (SM-2 style, like Anki) ---------- */
const deckOf=id=>decks.find(d=>d.id===id);
const newLim=d=>d&&Number.isFinite(d.newPerDay)?d.newPerDay:NEW_PER_DAY;
const revLim=d=>d&&Number.isFinite(d.revPerDay)?d.revPerDay:Infinity;
function doneToday(key,did){const n=stats[key];return n&&n.date===dayKey()?(n.by[did]||0):0}
function bump(key,did,by){const t=dayKey();if(!stats[key]||stats[key].date!==t)stats[key]={date:t,by:{}};stats[key].by[did]=Math.max(0,(stats[key].by[did]||0)+by)}
function newLeft(did){return Math.max(0,newLim(deckOf(did))-doneToday('newToday',did))}
function revLeft(did){return Math.max(0,revLim(deckOf(did))-doneToday('revToday',did))}
function counts(did){
  let nw=0,lr=0,rv=0;const e=eod();
  for(const c of cards){if(c.deck!==did)continue;
    if(c.state==='new')nw++;else if(c.state==='review'){if(c.due<=e)rv++}else if(c.due<=e)lr++}
  return {nw:Math.min(nw,newLeft(did)),lr,rv:Math.min(rv,revLeft(did)),allNew:nw,allRev:rv,total:cards.filter(c=>c.deck===did).length};
}
function nextCard(did){
  const now=Date.now(),pool=cards.filter(c=>c.deck===did),byDue=(a,b)=>a.due-b.due;
  const lrn=pool.filter(c=>(c.state==='learn'||c.state==='relearn')&&c.due<=now).sort(byDue);if(lrn[0])return lrn[0];
  if(revLeft(did)>0){const rev=pool.filter(c=>c.state==='review'&&c.due<=eod()).sort(byDue);if(rev[0])return rev[0]}
  if(newLeft(did)>0){const nw=pool.filter(c=>c.state==='new').sort((a,b)=>a.created-b.created);if(nw[0])return nw[0]}
  return pool.filter(c=>(c.state==='learn'||c.state==='relearn')&&c.due<=now+20*MIN).sort(byDue)[0]||null;
}
function schedule(c,g){
  const n={...c},now=Date.now(),re=c.state==='relearn',steps=re?RSTEPS:STEPS;n.reps=(c.reps||0)+1;
  const grad=days=>{n.state='review';n.ivl=days;n.step=0;n.due=sod()+days*DAY};
  if(c.state!=='review'){
    const step=c.state==='new'?0:(c.step||0),ls=re?'relearn':'learn';
    if(g===1){n.state=ls;n.step=0;n.due=now+steps[0]*MIN}
    else if(g===2){n.state=ls;n.step=step;const a=steps[step],b=steps[step+1];n.due=now+(b?(a+b)/2:a*1.5)*MIN}
    else if(g===3){if(step+1<steps.length){n.state=ls;n.step=step+1;n.due=now+steps[step+1]*MIN}else grad(re?Math.max(1,c.ivl):1)}
    else grad(re?Math.max(1,c.ivl)+1:4);
  }else{
    const ivl=c.ivl||1,ease=c.ease||2.5;
    const hard=Math.max(ivl+1,Math.round(ivl*1.2)),good=Math.max(hard+1,Math.round(ivl*ease)),easy=Math.max(good+1,Math.round(ivl*ease*1.3));
    if(g===1){n.lapses=(c.lapses||0)+1;n.ease=Math.max(1.3,ease-.2);n.ivl=Math.max(1,Math.round(ivl*.5));n.state='relearn';n.step=0;n.due=now+RSTEPS[0]*MIN}
    else{grad(g===2?hard:g===3?good:easy);n.ease=g===2?Math.max(1.3,ease-.15):g===4?ease+.15:ease}
  }
  return n;
}
function span(n){
  if(n.state==='review')return ivlTxt(n.ivl);
  const m=Math.max(1,Math.round((n.due-Date.now())/MIN));return m<60?m+'m':Math.round(m/60)+'h';
}
function ivlTxt(d){return d<31?d+'d':d<365?(d/30).toFixed(1).replace('.0','')+'mo':(d/365).toFixed(1).replace('.0','')+'y'}
function dueTxt(c){
  if(c.state==='new')return 'New';
  const diff=c.due-Date.now();
  if(c.state!=='review')return diff<=0?'Learning':'In '+span(c);
  if(c.due<=eod())return 'Due today';
  return 'In '+Math.round((c.due-sod())/DAY)+'d';
}

/* ---------- views ---------- */
function go(v){view=v;undo=v.name==='study'?undo:[];render();window.scrollTo(0,0)}
function render(){({home,study,browse,progress,import:importView,login,loading})[view.name]();seal.sync(view.name==='import'&&view.tab==='ai'&&!view.imp,view.name==='import'&&!!view.imp)}
/* ---------- tiny seal game in the corner of the Make cards from notes screen ---------- */
const seal=(()=>{
  const W=240,H=118,SEA=70,SX=34,DEEP=30;
  let hold=0,box=null,ask=null,cv=null,x=null,raf=0,last=0,st='idle',t=0,y=0,vy=0,spd=0,dist=0,best=0,bergs=[],gap=0,bye=0;
  const reset=()=>{y=0;vy=0;hold=0;spd=130;dist=0;bergs=[];gap=160};
  function build(){
    box=document.createElement('div');box.className='seal';
    box.innerHTML=`<button type="button" class="seal-x" aria-label="Close the game">×</button><canvas tabindex="0" aria-label="Seal game while your cards are made. Press Space or Up to jump over the icebergs, or Down to dive under them. On a touch screen, tap the top half to jump and the bottom half to dive."></canvas>`;
    ask=document.createElement('button');ask.type='button';ask.className='seal-ask';ask.textContent='Feeling bored?';ask.onclick=open;
    cv=box.querySelector('canvas');
    const r=devicePixelRatio||1;cv.width=W*r;cv.height=H*r;x=cv.getContext('2d');x.scale(r,r);
    cv.addEventListener('pointerdown',e=>{e.preventDefault();cv.focus({preventScroll:true});hop(e.offsetY>SEA)});
    box.querySelector('.seal-x').onclick=()=>{shut();document.body.appendChild(ask);ask.focus({preventScroll:true})};
  }
  function hop(dive){
    if(bye)return;
    if(st!=='play'){reset();st='play';last=0;loop();return}
    if(y===0&&vy===0)vy=dive?200:-310;
  }
  addEventListener('keydown',e=>{
    if(!box||!box.isConnected||!/^(Space|ArrowUp|ArrowDown|KeyW|KeyS)$/.test(e.code))return;
    const g=e.target,tag=g&&g.tagName;
    if(g!==cv&&(/^(INPUT|TEXTAREA|SELECT|BUTTON|A|LABEL)$/.test(tag)||g.isContentEditable))return;
    e.preventDefault();hop(e.code==='ArrowDown'||e.code==='KeyS');
  });
  function loop(){cancelAnimationFrame(raf);raf=requestAnimationFrame(step)}
  function step(now){
    const dt=last?Math.min((now-last)/1000,.05):0;last=now;t+=dt;
    if(st==='play'){
      spd=Math.min(spd+4*dt,240);dist+=spd*dt;
      if(y<0||(y===0&&vy<0)){vy+=1150*dt;y+=vy*dt;if(y>=0)y=vy=0}            // in the air
      else if(y>0||vy>0){if(hold>0)hold-=dt;else{vy-=300*dt;y+=vy*dt}if(y>DEEP){y=DEEP;vy=0;hold=.5}if(y<=0)y=vy=0} // under water
      gap-=spd*dt;
      if(gap<=0){const w=12+Math.random()*12,h=12+Math.random()*14;const p=Math.random();bergs.push({x:W+4,w,h,p,sub:8+p*6});gap=w+120+Math.random()*130}
      bergs.forEach(b=>b.x-=spd*dt);bergs=bergs.filter(b=>b.x+b.w>-4);
      const top=SEA-12+y;
      for(const b of bergs)if(b.x<SX+16&&b.x+b.w>SX+3&&top<SEA+b.sub&&top+10>SEA-b.h+3){st='over';best=Math.max(best,score());break}
    }
    draw();
    if(st==='play')loop();
  }
  const score=()=>Math.floor(dist/12);
  function draw(){
    x.clearRect(0,0,W,H);x.fillStyle='#000';x.fillRect(0,0,W,H);
    x.strokeStyle='#fff';x.fillStyle='#fff';x.lineWidth=2;x.lineJoin='round';x.lineCap='round';
    // sea
    x.beginPath();for(let i=0;i<=W;i+=4)x.lineTo(i,SEA+2+Math.sin((i+dist)/9)*1.5);x.stroke();
    x.globalAlpha=.4;x.beginPath();for(let i=6;i<W;i+=22){const k=(i-dist*.6)%W,j=k<0?k+W:k;x.moveTo(j,SEA+40);x.lineTo(j+7,SEA+40)}x.stroke();x.globalAlpha=1;
    // icebergs
    for(const b of bergs){x.beginPath();x.moveTo(b.x,SEA+2);x.lineTo(b.x+b.w*(.25+b.p*.2),SEA-b.h);x.lineTo(b.x+b.w*.7,SEA-b.h*.7);x.lineTo(b.x+b.w,SEA+2);x.closePath();x.fill();
      x.globalAlpha=.5;x.beginPath();x.moveTo(b.x+1,SEA+3);x.lineTo(b.x+b.w*(.2+b.p*.2),SEA+b.sub);x.lineTo(b.x+b.w*.8,SEA+b.sub*.8);x.lineTo(b.x+b.w-1,SEA+3);x.stroke();x.globalAlpha=1}
    // seal
    const by=SEA-6+y+(y===0&&st==='play'?Math.sin(t*10)*1:0),up=y<0?-.25:hold>0?0:y>0||vy>0?(vy>0?.4:-.3):0;
    x.save();x.translate(SX+9,by);x.rotate(up);
    x.beginPath();x.ellipse(0,0,10,6,0,0,Math.PI*2);x.fill();             // body
    x.beginPath();x.arc(9,-5,5,0,Math.PI*2);x.fill();                     // head
    x.beginPath();x.moveTo(-9,0);x.lineTo(-15,-4);x.lineTo(-15,4);x.closePath();x.fill(); // tail
    x.fillStyle='#000';x.beginPath();x.arc(11,-6,1.2,0,Math.PI*2);x.fill(); // eye
    x.restore();
    if(y>4){x.globalAlpha=.6;for(let i=0;i<3;i++){const k=(t*3+i/3)%1;x.beginPath();x.arc(SX+20+i*3,by-4-k*(y-2),1.3,0,Math.PI*2);x.stroke()}x.globalAlpha=1} // bubbles
    // words
    x.fillStyle='#fff';x.font='600 11px Fredoka,Nunito,system-ui,sans-serif';x.textBaseline='top';
    x.textAlign='right';x.fillText(String(score()).padStart(4,'0')+(best?`  best ${best}`:''),W-8,7);
    x.textAlign='left';
    const msg=bye?'Your cards are ready!':st==='idle'?'Tap or press Space to play':st==='over'?'Bonk! Tap to try again':'';
    if(msg)x.fillText(msg,8,7);
    if(st==='idle'&&!bye){x.globalAlpha=.6;x.font='600 10px Fredoka,Nunito,system-ui,sans-serif';x.fillText('Up to jump · Down to dive',8,21);x.globalAlpha=1}
  }
  function open(){ask.remove();document.body.appendChild(box);document.body.classList.add('seal-on');st='idle';reset();draw();cv.focus({preventScroll:true})}
  function shut(){cancelAnimationFrame(raf);clearTimeout(bye);bye=0;box.remove();document.body.classList.remove('seal-on');st='idle'}
  function stop(){if(!box)return;shut();ask.remove()}
  return {sync(on,done){
    if(!box)build();
    if(on){if(bye){clearTimeout(bye);bye=0;draw()}
      if(!box.isConnected&&!ask.isConnected)document.body.appendChild(ask);return}
    ask.remove();
    if(!box.isConnected||bye)return;
    if(!done)return stop();
    cancelAnimationFrame(raf);bye=setTimeout(stop,1600);draw();
  }};
})();

function loading(){app.innerHTML='<div class="loading">Loading your decks…</div>'}

function streakDays(){let n=0;for(let i=(stats.days[dayKey()]?0:1);;i++){if(stats.days[dayKey(Date.now()-i*DAY)])n++;else break}return n}
let lastLit=null;
function updStreak(){
  const n=streakDays(),lit=!!stats.days[dayKey()],el=$('#streak');
  el.innerHTML=`${'<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M12 2.5c.6 3.2 2.6 4.9 4.3 6.8 1.5 1.7 2.7 3.6 2.7 6.1 0 3.9-3.1 6.6-7 6.6s-7-2.7-7-6.6c0-2.6 1.3-4.4 2.9-5.8.2 1.6.9 2.8 2.1 3.5-.4-3.9 1-7.6 2-10.6z" fill="currentColor"/></svg>'}<span>${n}</span><span class="u">day${n===1?'':'s'}</span>`;
  el.title=lit?`${n}-day streak. You studied today.`:n?`${n}-day streak. Study today to keep it going.`:'No streak yet. Review a card to start one.';
  el.setAttribute('aria-label',el.title);
  el.classList.toggle('lit',lit);if(lit&&lastLit===false){el.classList.remove('lit');void el.offsetWidth;el.classList.add('lit')}
  lastLit=lit;
}
function home(){
  updStreak();
  let due=0,nw=0,best=null,bestN=0;
  const rows=decks.slice().sort((a,b)=>a.created-b.created).map(d=>{
    const k=counts(d.id),w=k.lr+k.rv+k.nw;due+=k.lr+k.rv;nw+=k.nw;if(w>bestN){bestN=w;best=d}
    const n=(v,cl,l)=>`<span class="n ${v?cl:'z'}" title="${l}">${v}</span>`;
    return `<li class="lrow">
      <div class="dn"><span class="tab" style="--c:${esc(d.color)}"></span><div><button class="deck-n" data-study="${esc(d.id)}" type="button">${esc(d.name)}</button><small>${k.total} card${k.total===1?'':'s'}${newLim(d)!==NEW_PER_DAY||Number.isFinite(revLim(d))?` · ${newLim(d)} new a day`:''}</small></div></div>
      ${n(k.nw,'c-new','New')}${n(k.lr,'c-lrn','Learning')}${n(k.rv,'c-rev','Review')}
      <div class="acts"><button class="btn ghost" data-browse="${esc(d.id)}" type="button">Cards</button><button class="btn${w?' pri':''}" data-study="${esc(d.id)}" type="button">Study</button></div></li>`}).join('');
  const total=due+nw,next=best?nextCard(best.id):null;
  const today=dayKey(),todayN=stats.days[today]||0;
  const streak=streakDays();
  const L=Math.min(5,Math.max(1,total-1));let layers='';for(let i=L;i>=1;i--)layers+=`<span class="layer" style="--i:${i}"></span>`;
  const top=next?`<span class="hd"><span class="tab" style="--c:${esc(best.color)}"></span>${esc(best.name)}</span><div class="q">${fmt(next.front)}</div>`
    :`<span class="hd">Nothing waiting</span><div class="q quiet">${decks.length?'You’re all caught up.':'Your first deck will appear here.'}</div>`;
  const s=n=>n===1?'':'s';
  app.innerHTML=`
  <section class="hero">
    <div class="stack" ${best?`data-study="${esc(best.id)}" role="button" tabindex="0" aria-label="Study ${esc(best.name)}"`:''}>${layers}<div class="idx ruled">${top}</div></div>
    <div>
      <h1>${total?`${total} card${s(total)} to study today`:'Nothing due today'}</h1>
      <p>${total?`${due} to review and ${nw} new. ${best?`The biggest pile is ${esc(best.name)}.`:''}`:'You’ve studied everything that was due. Add new cards, or come back tomorrow.'}
      You’ve reviewed ${todayN} card${s(todayN)} today${streak>1?` and studied ${streak} days in a row`:''}.</p>
      ${best?`<button class="btn pri go" data-study="${esc(best.id)}" type="button">Study ${esc(best.name)}</button>`:''}
    </div>
  </section>
  <div class="sec-h"><h2>Decks</h2><button class="btn" id="aimk" type="button">Make cards from notes</button><button class="btn" id="nd" type="button">New deck</button></div>
  <form class="newdeck" id="ndf" hidden><input type="text" id="ndn" placeholder="Deck name, for example Japanese N5 vocab" maxlength="80" autocomplete="off"><button class="btn pri" type="submit">Create deck</button><button class="btn ghost" type="button" id="ndc">Cancel</button></form>
  ${rows?`<ul class="ledger"><li class="lrow head"><span>Deck</span><span>New</span><span>Learning</span><span>Review</span><span></span></li>${rows}</ul>`:`<div class="empty">No decks yet. Create one to start adding cards.</div>`}
  ${sample?`<p class="note">These are sample decks with made-up review history, so you can try things out. The history clears and your own progress is saved from your first change.</p>`:''}
  <div class="backup"><p class="note" id="sync" role="status">${esc(syncText())}</p>
    <div class="acts">${store.sb?`<button class="btn" id="acct" type="button">${store.user&&store.user.email?'Account':'Add email'}</button>`:''}<button class="btn ghost" id="bexp" type="button">Export backup</button><label class="btn ghost" for="bimp">Restore backup</label><input type="file" id="bimp" accept="application/json,.json" hidden></div></div>
  <p class="note">The background shows a slowly spinning dotted globe. <button class="linkbtn" id="inkt" type="button">${gl.on?'Turn it off':'Turn it on'}</button></p>
  <p class="note"><a href="${import.meta.env.BASE_URL}privacy.html">Privacy policy</a></p>`;
  $('#bexp').onclick=exportBackup;
  $('#bimp').onchange=e=>{const f=e.target.files[0];if(f)importBackup(f);e.target.value=''};
  if($('#acct'))$('#acct').onclick=accountDlg;
  $('#inkt').onclick=globeToggle;
  const st=app.querySelector('.stack[data-study]');if(st)st.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();st.click()}};
  const f=$('#ndf');
  $('#nd').onclick=()=>{f.hidden=false;$('#ndn').focus()};
  $('#aimk').onclick=()=>go({name:'import',deck:null,tab:'ai'});
  $('#ndc').onclick=()=>{f.hidden=true};
  f.onsubmit=e=>{e.preventDefault();const name=$('#ndn').value.trim();if(!name)return;touch();
    const d={id:uid(),name,color:COLORS[decks.length%COLORS.length],created:Date.now()};decks.push(d);store.put('decks',d);go({name:'browse',deck:d.id,adding:true})};
}

function study(){
  updStreak();
  const d=decks.find(x=>x.id===view.deck);if(!d)return go({name:'home'});
  if(!view.card){view.card=nextCard(d.id);view.shown=false}
  const c=view.card,k=counts(d.id);
  const head=`<div class="st-top"><button class="btn ghost" id="back" type="button">All decks</button><h2>${esc(d.name)}</h2>
    <div class="cnt"><span class="c-new${c&&c.state==='new'?' cur':''}">${k.nw}</span><span class="c-lrn${c&&(c.state==='learn'||c.state==='relearn')?' cur':''}">${k.lr}</span><span class="c-rev${c&&c.state==='review'?' cur':''}">${k.rv}</span></div></div>`;
  if(!c){
    const later=cards.filter(x=>x.deck===d.id&&x.state!=='new'&&x.state!=='review'&&x.due<=eod()).sort((a,b)=>a.due-b.due)[0];
    const nextRev=cards.filter(x=>x.deck===d.id&&x.state==='review').sort((a,b)=>a.due-b.due)[0];
    const capN=k.allNew>0&&newLeft(d.id)===0,capR=k.allRev>0&&revLeft(d.id)===0;
    const capped=capN||capR?`You’ve hit today’s limit${capN&&capR?'s':''}: ${[capN&&`${newLim(d)} new card${newLim(d)===1?'':'s'}`,capR&&`${revLim(d)} review${revLim(d)===1?'':'s'}`].filter(Boolean).join(' and ')}. ${[capN&&`${k.allNew} new`,capR&&`${k.allRev} due for review`].filter(Boolean).join(' and ')} still waiting.`:'';
    const msg=capped||(later?`Some learning cards come back in ${span(later)}.`:nextRev?`Next review ${dueTxt(nextRev).toLowerCase()}.`:k.total?'All caught up.':'This deck has no cards yet.');
    app.innerHTML=head+`<div class="done ruled"><span class="hd">${esc(d.name)}</span><h2>${k.total?'Done for now':'Empty deck'}</h2><p>${esc(msg)}</p>
      <div class="tools">${undo.length?'<button class="btn" id="undo" type="button">Undo last answer</button>':''}${capped?'<button class="btn" id="lim" type="button">Change daily limits</button>':''}<button class="btn" data-browse="${esc(d.id)}" type="button">${k.total?'Browse cards':'Add cards'}</button><button class="btn pri" id="back2" type="button">Back to decks</button></div></div>`;
    $('#back2').onclick=()=>go({name:'home'});if($('#lim'))$('#lim').onclick=()=>limitsDlg(d);
  }else{
    const btns=[1,2,3,4].map(g=>`<button class="g k${g}" data-g="${g}" type="button">${['Again','Hard','Good','Easy'][g-1]}<small>${span(schedule(c,g))} <kbd>${g}</kbd></small></button>`).join('');
    app.innerHTML=head+`<div class="stage"><article class="fc${view.shown?' flip':''}" id="fc" aria-live="polite">
      <div class="face front ruled"><span class="hd">${c.state==='new'?'New card':c.state==='review'?'Review':'Learning'}</span><div class="q">${fmt(c.front)}</div></div>
      <div class="face back ruled"><span class="hd">${esc(c.front.replace(/\n/g,' '))}</span><div class="a">${fmt(c.back)}</div></div>
    </article></div>
    <div class="bar">${view.shown?`<div class="grades">${btns}</div>`:`<button class="btn pri reveal" id="show" type="button">Show answer <kbd>Space</kbd></button>`}</div>
    <div class="tools"><button class="btn ghost" id="undo" type="button" ${undo.length?'':'disabled'}>Undo <kbd>Z</kbd></button><button class="btn ghost" id="edit" type="button">Edit card <kbd>E</kbd></button></div>`;
    $('#fc').onclick=()=>{if(!view.shown)reveal()};
    if(!view.shown)$('#show').onclick=reveal;
    app.querySelectorAll('[data-g]').forEach(b=>b.onclick=()=>answer(+b.dataset.g));
    $('#edit').onclick=()=>editCard(c);
  }
  $('#back').onclick=()=>go({name:'home'});
  const u=$('#undo');if(u)u.onclick=doUndo;
}
function reveal(){view.shown=true;const fc=$('#fc');fc.classList.add('flip');setTimeout(()=>{if(view.name==='study'&&view.shown)study()},matchMedia('(prefers-reduced-motion: reduce)').matches?0:420)}
function answer(g){
  const c=view.card;if(!c||!view.shown)return;touch();
  const prev={...c},wasNew=c.state==='new',wasRev=c.state==='review';
  Object.assign(c,schedule(c,g));
  const t=dayKey();stats.days[t]=(stats.days[t]||0)+1;
  stats.right=stats.right||{};if(g>1)stats.right[t]=(stats.right[t]||0)+1;
  if(wasNew)bump('newToday',c.deck,1);if(wasRev)bump('revToday',c.deck,1);
  undo.push({prev,wasNew,wasRev,right:g>1,day:t});if(undo.length>30)undo.shift();
  store.put('cards',c);store.stats();view.card=null;view.shown=false;study();
}
function doUndo(){
  const u=undo.pop();if(!u)return;const c=cards.find(x=>x.id===u.prev.id);if(!c)return;
  Object.assign(c,u.prev);stats.days[u.day]=Math.max(0,(stats.days[u.day]||1)-1);
  if(u.right&&stats.right)stats.right[u.day]=Math.max(0,(stats.right[u.day]||1)-1);
  if(u.wasNew&&stats.newToday.date===u.day)bump('newToday',c.deck,-1);
  if(u.wasRev&&stats.revToday&&stats.revToday.date===u.day)bump('revToday',c.deck,-1);
  store.put('cards',c);store.stats();view.card=c;view.shown=false;study();toast('Answer undone');
}

function browse(){
  const d=decks.find(x=>x.id===view.deck);if(!d)return go({name:'home'});
  const q=(view.q||'').toLowerCase();
  const all=cards.filter(c=>c.deck===d.id),list=all.filter(c=>!q||(c.front+' '+c.back).toLowerCase().includes(q)).sort((a,b)=>b.created-a.created);
  app.innerHTML=`<div class="st-top"><button class="btn ghost" id="back" type="button">All decks</button><h2>${esc(d.name)}</h2><button class="btn pri" id="go" type="button" style="margin-left:auto" ${all.length?'':'disabled'}>Study</button></div>
  <form class="addf" id="addf">
    <div><label for="af">Front</label><textarea id="af" placeholder="Question or word" required></textarea></div>
    <div><label for="ab">Back</label><textarea id="ab" placeholder="Answer" required></textarea></div>
    <div class="row"><span class="hint">Use **bold**, *italic* and \`code\`. <span class="keys"><kbd>Ctrl</kbd>+<kbd>Enter</kbd> adds.</span></span><button class="btn pri" type="submit">Add card</button></div>
  </form>
  <div class="tb"><input type="search" id="q" placeholder="Search ${all.length} card${all.length===1?'':'s'}" value="${esc(view.q||'')}" autocomplete="off"><button class="btn" id="imp" type="button">Import</button><button class="btn" id="exp" type="button">Copy all</button></div>
  ${list.length?`<div class="list">${list.map(c=>`<button class="item" data-id="${esc(c.id)}" type="button"><span class="f">${esc(c.front.replace(/\n/g,' '))}</span><span class="b">${esc(c.back.replace(/\n/g,' '))}</span><span class="d st-${esc(c.state)}">${dueTxt(c)}</span></button>`).join('')}</div>`:`<div class="empty">${q?'No cards match that search.':'No cards yet. Add your first one above, or import a list.'}</div>`}
  <div class="danger-zone"><button class="btn" id="lim" type="button">Daily limits <span class="lim-v">${newLim(d)} new · ${Number.isFinite(revLim(d))?revLim(d)+' review'+(revLim(d)===1?'':'s'):'no review limit'}</span></button><button class="btn ghost" id="ren" type="button">Rename deck</button><button class="btn ghost danger" id="deld" type="button">Delete deck</button><span id="confirm"></span></div>`;
  $('#back').onclick=()=>go({name:'home'});
  $('#go').onclick=()=>go({name:'study',deck:d.id});
  const af=$('#af'),ab=$('#ab');
  if(view.adding){af.focus();view.adding=false}
  $('#addf').onsubmit=e=>{e.preventDefault();const f=af.value.trim(),b=ab.value.trim();if(!f||!b)return;touch();
    const c=newCard(d.id,f,b);cards.push(c);store.put('cards',c);view.adding=true;browse();toast('Card added')};
  [af,ab].forEach(t=>t.onkeydown=e=>{if(e.key==='Enter'&&(e.ctrlKey||e.metaKey)){e.preventDefault();$('#addf').requestSubmit()}});
  const qi=$('#q');qi.oninput=()=>{view.q=qi.value;const pos=qi.selectionStart;browse();const n=$('#q');n.focus();n.setSelectionRange(pos,pos)};
  app.querySelectorAll('.item').forEach(b=>b.onclick=()=>editCard(cards.find(c=>c.id===b.dataset.id)));
  $('#imp').onclick=()=>importDlg(d.id);
  $('#exp').onclick=async()=>{const txt=all.map(c=>c.front.replace(/[\t\n]/g,' ')+'\t'+c.back.replace(/[\t\n]/g,' ')).join('\n');
    try{await navigator.clipboard.writeText(txt);toast('Copied '+all.length+' cards as tab-separated text')}catch(e){toast('Copy was blocked by the browser')}};
  $('#lim').onclick=()=>limitsDlg(d);
  $('#ren').onclick=()=>{dialog(`<h3>Rename deck</h3><label>Name<input type="text" id="rn" value="${esc(d.name)}" maxlength="80"></label><div class="drow"><button class="btn ghost" value="cancel" type="button" data-close>Cancel</button><button class="btn pri" type="submit">Save</button></div>`,()=>{const v=$('#rn').value.trim();if(v){touch();d.name=v;store.put('decks',d);browse()}})};
  $('#deld').onclick=()=>{$('#confirm').innerHTML=`<span class="hint" style="margin:0 4px">Delete “${esc(d.name)}” and its ${all.length} cards?</span><button class="btn danger" id="yes" type="button">Yes, delete</button><button class="btn ghost" id="no" type="button">Keep</button>`;
    $('#no').onclick=()=>{$('#confirm').innerHTML=''};
    $('#yes').onclick=()=>{touch();all.forEach(c=>store.del('cards',c.id));cards=cards.filter(c=>c.deck!==d.id);decks=decks.filter(x=>x.id!==d.id);store.del('decks',d.id);toast('Deck deleted');go({name:'home'})}};
}
function newCard(deck,front,back){return {id:uid(),deck,front,back,created:Date.now(),state:'new',due:0,ivl:0,ease:2.5,reps:0,lapses:0,step:0}}

/* ---------- dialogs ---------- */
const dlg=$('#dlg'),dform=$('#dform');
function dialog(html,onSave){
  dform.innerHTML=html;dform.onsubmit=e=>{e.preventDefault();if(onSave()!==false)dlg.close()};
  dform.querySelectorAll('[data-close]').forEach(b=>b.onclick=()=>dlg.close());
  dlg.showModal();const f=dform.querySelector('input,textarea');if(f)f.focus();
}
function editCard(c){
  if(!c)return;
  dialog(`<h3>Edit card</h3>
    <label>Front<textarea id="ef">${esc(c.front)}</textarea></label>
    <label>Back<textarea id="eb">${esc(c.back)}</textarea></label>
    <label>Deck<select id="ed">${decks.map(d=>`<option value="${esc(d.id)}"${d.id===c.deck?' selected':''}>${esc(d.name)}</option>`).join('')}</select></label>
    <div class="drow"><button class="btn ghost danger left" type="button" id="edel">Delete card</button><button class="btn ghost" type="button" id="ereset">Reset progress</button><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn pri" type="submit">Save</button></div>`,
  ()=>{const f=$('#ef').value.trim(),b=$('#eb').value.trim();if(!f||!b){toast('Front and back both need text');return false}
    touch();c.front=f;c.back=b;c.deck=$('#ed').value;store.put('cards',c);
    if(view.name==='study'&&c.deck!==view.deck){view.card=null;view.shown=false}render();toast('Card saved')});
  $('#edel').onclick=()=>{const b=$('#edel');if(!b.dataset.sure){b.dataset.sure=1;b.textContent='Click again to delete';return}
    touch();cards=cards.filter(x=>x.id!==c.id);store.del('cards',c.id);undo=undo.filter(u=>u.prev.id!==c.id);if(view.card===c){view.card=null;view.shown=false}dlg.close();render();toast('Card deleted')};
  $('#ereset').onclick=()=>{touch();Object.assign(c,{state:'new',due:0,ivl:0,ease:2.5,reps:0,lapses:0,step:0});store.put('cards',c);if(view.card===c)view.card=null;dlg.close();render();toast('Progress reset, card is new again')};
}
/* ---------- import screen: drop a file or paste text, preview, then add ---------- */
function importDlg(deckId){go({name:'import',deck:deckId||null})}
const plain=t=>String(t).replace(/\*\*(.+?)\*\*|\*(.+?)\*|`(.+?)`/g,(_,x,y,z)=>x||y||z);
const cardKey=(f,b)=>(f+'\u0000'+b).toLowerCase().replace(/\s+/g,' ');
function setImp(r,fileName,name){
  const have=new Set(cards.map(c=>cardKey(c.front,c.back)));
  const base=name||(fileName||'').replace(/\.[^.]+$/,'').replace(/[_-]+/g,' ').trim();
  const known=view.deck&&deckOf(view.deck)?view.deck:null;
  view.imp={file:fileName||'',source:r.source,media:r.media||0,decks:r.decks||[],
    rows:r.cards.map(c=>({...c,on:true,dup:have.has(cardKey(c.front,c.back))})),
    mode:r.decks&&r.decks.length?'keep':'one',target:known||'__new',newName:base||'Imported cards',
    keep:true,swap:false,skipDup:true};
  view.busy=null;view.err=null;render();window.scrollTo(0,0);
}
async function readImport(file){
  if(!file)return;
  view.busy=`Reading ${file.name}…`;view.err=null;render();
  try{setImp(await readFile(file,LIBS),file.name)}
  catch(e){console.warn(e);view.busy=null;view.err=e&&e.message?e.message:'Could not read that file.';render()}
}
function impPicked(){const m=view.imp;return m.rows.filter(r=>r.on&&!(m.skipDup&&r.dup))}
function importView(){
  updStreak();
  const m=view.imp,s=n=>n===1?'':'s';
  const head=`<div class="st-top"><button class="btn ghost" id="back" type="button">All decks</button><h2>${view.tab==='ai'?'Make cards from notes':'Import cards'}</h2></div>`;
  if(!m&&view.tab==='ai')return aiView(head);
  if(!m){
    app.innerHTML=head+impTabs()+`
    <label class="drop${view.busy?' busy':''}" id="drop" for="ifile">
      <span class="drop-ic" aria-hidden="true"><i></i><i></i></span>
      <b>${view.busy?esc(view.busy):(matchMedia('(pointer:coarse)').matches?'Choose a file':'Drop a file here, or choose one')}</b>
      <span>Anki decks (.apkg), spreadsheets (.xlsx, .csv) and text files (.txt)</span>
      <input type="file" id="ifile" accept=".apkg,.colpkg,.csv,.tsv,.txt,.md,.xlsx,text/plain,text/csv" hidden>
    </label>
    ${view.err?`<p class="imp-err" role="alert">${esc(view.err)}</p>`:''}
    <div class="or"><span>or paste text</span></div>
    <form class="paste" id="pf">
      <textarea id="itx" rows="7" placeholder="bonjour - hello&#10;merci :: thank you&#10;au revoir;goodbye">${esc(view.text||'')}</textarea>
      <div class="row"><span class="hint" id="icount">One card per line. Separate front and back with a tab, “ - ”, “::” or “;”. Q: and A: lines work too.</span><button class="btn pri" type="submit" id="ipre" disabled>Preview cards</button></div>
    </form>`;
    tabsWire();
    const fi=$('#ifile'),dz=$('#drop'),tx=$('#itx');
    fi.onchange=()=>{readImport(fi.files[0]);fi.value=''};
    dz.ondragover=e=>{e.preventDefault();dz.classList.add('over')};
    dz.ondragleave=()=>dz.classList.remove('over');
    dz.ondrop=e=>{e.preventDefault();e.stopPropagation();dz.classList.remove('over');readImport(e.dataTransfer.files[0])};
    const upd=()=>{view.text=tx.value;const n=parseText(tx.value).length;$('#ipre').disabled=!n;$('#ipre').textContent=n?`Preview ${n} card${s(n)}`:'Preview cards'};
    tx.oninput=upd;upd();
    $('#pf').onsubmit=e=>{e.preventDefault();const r=parseText(tx.value);if(r.length)setImp({cards:r,source:'text'},'')};
    $('#back').onclick=()=>go({name:'home'});
    return;
  }
  const pick=impPicked(),dups=m.rows.filter(r=>r.dup).length,withSched=m.rows.filter(r=>r.sched).length;
  const deckOpts=decks.map(d=>`<option value="${esc(d.id)}"${m.target===d.id?' selected':''}>${esc(d.name)}</option>`).join('')+`<option value="__new"${m.target==='__new'?' selected':''}>New deck…</option>`;
  const MAX=400,shown=m.rows.slice(0,MAX);
  const sub=m.source==='ai'?'Made by AI from your notes. Check them, untick any you don’t want, and tap a card to fix it.':[m.file?esc(m.file):'Pasted text',m.decks.length>1?`${m.decks.length} decks`:'',m.media?`${m.media} picture${s(m.media)} and sound${s(m.media)} left out, since Flashz cards are text only`:''].filter(Boolean).join(' · ');
  app.innerHTML=head+`
  <div class="imp-h"><div><h3>${m.rows.length} card${s(m.rows.length)} found</h3><p class="hint">${sub}</p></div><button class="btn ghost" id="iagain" type="button">${m.source==='ai'?'Back to my notes':'Choose a different file'}</button></div>
  <div class="imp-o">
    <fieldset><legend>Put them in</legend>
      ${m.decks.length?`<label class="chk"><input type="radio" name="im" value="keep"${m.mode==='keep'?' checked':''}>${m.decks.length>1?'Keep the Anki decks':'Its own deck'} <span class="hint">${esc(m.decks.slice(0,4).join(', '))}${m.decks.length>4?` and ${m.decks.length-4} more`:''}</span></label>
      <label class="chk"><input type="radio" name="im" value="one"${m.mode==='one'?' checked':''}>One deck I choose</label>`:''}
      <div class="imp-deck"${m.mode==='one'?'':' hidden'}><select id="itg" aria-label="Deck">${deckOpts}</select><input type="text" id="inn" maxlength="80" aria-label="New deck name" value="${esc(m.newName)}"${m.target==='__new'?'':' hidden'}></div>
    </fieldset>
    <fieldset><legend>Options</legend>
      <label class="chk"><input type="checkbox" id="isw"${m.swap?' checked':''}>Swap front and back</label>
      ${dups?`<label class="chk"><input type="checkbox" id="isd"${m.skipDup?' checked':''}>Skip ${dups} card${s(dups)} you already have</label>`:''}
      ${withSched?`<label class="chk"><input type="checkbox" id="iks"${m.keep?' checked':''}>Keep Anki review progress <span class="hint">${withSched} card${s(withSched)} already learned</span></label>`:''}
    </fieldset>
  </div>
  <div class="tb imp-tb"><span class="hint">${pick.length} of ${m.rows.length} selected. Tap a card to fix it.</span><button class="btn ghost" id="iall" type="button">Select all</button><button class="btn ghost" id="inone" type="button">Select none</button></div>
  <div class="list ilist">${shown.map((r,i)=>{const [f,b]=(m.swap?[r.back,r.front]:[r.front,r.back]).map(plain),off=!r.on||(m.skipDup&&r.dup);
    return `<div class="irow${off?' off':''}"><input type="checkbox" data-i="${i}" aria-label="Import this card"${r.on?' checked':''}${m.skipDup&&r.dup?' disabled':''}>
      <button class="item" data-e="${i}" type="button"><span class="f">${esc(f.replace(/\n/g,' '))}</span><span class="b">${esc(b.replace(/\n/g,' '))}</span><span class="d">${r.dup?'Already have':m.mode==='keep'&&m.decks.length>1?esc(r.deck.split('::').pop()):r.sched&&m.keep?'Learned':''}</span></button></div>`}).join('')}</div>
  ${m.rows.length>MAX?`<p class="note">Showing the first ${MAX}. The other ${m.rows.length-MAX} will be imported too.</p>`:''}
  <div class="imp-go"><button class="btn pri" id="igo" type="button"${pick.length?'':' disabled'}>Import ${pick.length} card${s(pick.length)}</button></div>`;
  $('#back').onclick=()=>go({name:'home'});
  $('#iagain').onclick=()=>{view.imp=null;render()};
  app.querySelectorAll('input[name=im]').forEach(x=>x.onchange=()=>{m.mode=x.value;importView()});
  $('#itg').onchange=e=>{m.target=e.target.value;importView()};
  $('#inn').oninput=e=>{m.newName=e.target.value};
  $('#isw').onchange=e=>{m.swap=e.target.checked;importView()};
  if($('#isd'))$('#isd').onchange=e=>{m.skipDup=e.target.checked;importView()};
  if($('#iks'))$('#iks').onchange=e=>{m.keep=e.target.checked;importView()};
  $('#iall').onclick=()=>{m.rows.forEach(r=>r.on=true);importView()};
  $('#inone').onclick=()=>{m.rows.forEach(r=>r.on=false);importView()};
  app.querySelectorAll('[data-i]').forEach(x=>x.onchange=()=>{m.rows[+x.dataset.i].on=x.checked;const y=scrollY;importView();scrollTo(0,y)});
  app.querySelectorAll('[data-e]').forEach(x=>x.onclick=()=>{const r=m.rows[+x.dataset.e];
    dialog(`<h3>Fix this card</h3><label>Front<textarea id="xf">${esc(r.front)}</textarea></label><label>Back<textarea id="xb">${esc(r.back)}</textarea></label>
      <div class="drow"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn pri" type="submit">Save</button></div>`,
    ()=>{const f=$('#xf').value.trim(),b=$('#xb').value.trim();if(!f||!b){toast('Front and back both need text');return false}
      const y=scrollY;r.front=f;r.back=b;r.on=true;importView();scrollTo(0,y)})});
  $('#igo').onclick=doImport;
}
function doImport(){
  const m=view.imp,list=impPicked();if(!list.length)return;
  if(m.mode==='one'&&m.target==='__new'&&!m.newName.trim()){toast('Give the new deck a name');$('#inn').focus();return}
  touch();
  const t=Date.now(),newDecks=[],made=[];let lastDeck=null;
  const deckFor=name=>{name=name.trim()||'Imported cards';let d=decks.find(x=>x.name===name);
    if(!d){d={id:uid(),name,color:COLORS[decks.length%COLORS.length],created:Date.now()+decks.length};decks.push(d);newDecks.push(d)}return d.id};
  const one=m.mode==='one'?(m.target==='__new'?deckFor(m.newName):m.target):null;
  list.forEach((r,i)=>{const [f,b]=m.swap?[r.back,r.front]:[r.front,r.back];
    const c=newCard(one||deckFor(r.deck),f,b);c.created=t+i;if(m.keep&&r.sched&&!m.swap)Object.assign(c,r.sched);
    cards.push(c);made.push(c);lastDeck=c.deck});
  newDecks.forEach(d=>store.put('decks',d));
  if(store.putMany)store.putMany('cards',made);else made.forEach(c=>store.put('cards',c));
  const nd=new Set(made.map(c=>c.deck)).size;
  toast(`Imported ${made.length} card${made.length===1?'':'s'}${nd>1?` into ${nd} decks`:''}`);
  view.imp=null;view.text='';view.aiText='';
  go(nd>1?{name:'home'}:{name:'browse',deck:lastDeck});
}

/* ---------- AI cards: notes or a study guide go to the make-cards Edge Function (OpenRouter) ---------- */
function impTabs(){return `<div class="seg imp-tabs" role="tablist"><button type="button" role="tab" data-tab="file" aria-selected="${view.tab!=='ai'}">File or list</button><button type="button" role="tab" data-tab="ai" aria-selected="${view.tab==='ai'}">Notes, with AI</button></div>`}
function tabsWire(){app.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{if(view.ai)return;view.tab=b.dataset.tab;view.err=null;render()})}
const AI_PART=12000,AI_MAX=150000,AI_AT_ONCE=3; // parts sent to the AI at the same time
function splitNotes(t){
  const parts=[];let cur='';
  const push=x=>{if(x.trim())parts.push(x.trim())};
  const pieces=t.split(/\n\s*\n/).flatMap(p=>{if(p.length<=AI_PART)return [p];
    const out=[];let c='';for(const l of p.split(/(?<=[.!?])\s+|\n/)){if(c.length+l.length+1>AI_PART){out.push(c);c=''}c+=(c?' ':'')+l}
    out.push(c);return out.flatMap(x=>x.length>AI_PART?x.match(new RegExp(`[\\s\\S]{1,${AI_PART}}`,'g')):[x])});
  for(const p of pieces){if(cur&&cur.length+p.length+2>AI_PART){push(cur);cur=''}cur+=(cur?'\n\n':'')+p}
  push(cur);return parts;
}
function aiReady(){return !!(store.sb&&store.user)}
function aiView(head){
  const t=view.aiText||'',amt=view.aiAmt||'normal',run=view.ai;
  const words=(t.match(/\S+/g)||[]).length,parts=t.trim()?splitNotes(t.slice(0,AI_MAX)).length:0;
  const why=!SB_URL||!SB_KEY?'AI cards need cloud backup (Supabase) set up for this copy of Flashz.':!aiReady()?'Sign in, or continue without an account, to use AI cards.':'';
  app.innerHTML=head+impTabs()+`
  <form class="paste ai" id="af">
    <p class="hint ai-lead">Paste your notes or a study guide. AI picks out the key facts and writes the cards, then you check them before they’re added.</p>
    <textarea id="atx" rows="12" placeholder="Paste notes or a study guide here…"${run?' readonly':''}>${esc(t)}</textarea>
    <div class="row ai-row">
      <label class="btn ghost ai-file">${view.aiLoad?'Reading file…':'Open a file'}<input type="file" id="afile" accept=".pdf,.docx,.txt,.md,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document,text/plain,text/markdown" hidden${run||view.aiLoad?' disabled':''}></label>
      <span class="hint" id="acount">${words?`${words.toLocaleString()} words${parts>1?` · read in ${parts} parts`:''}${t.length>AI_MAX?' · only the first '+AI_MAX.toLocaleString()+' characters are used':''}`:''}</span>
    </div>
    <fieldset class="ai-amt"><legend>How many cards</legend>
      <div class="seg">${[['few','Fewer','Just the main points'],['normal','Normal','All the key facts'],['many','More','Every detail']].map(([v,l,h])=>`<label><input type="radio" name="aa" value="${v}"${amt===v?' checked':''}${run?' disabled':''}><span><b>${l}</b><small>${h}</small></span></label>`).join('')}</div>
    </fieldset>
    ${view.err?`<p class="imp-err" role="alert">${esc(view.err)}</p>`:''}
    ${why?`<p class="imp-err">${esc(why)}</p>`:''}
    <div class="row ai-go">
      ${run?`<span class="hint ai-busy" role="status"><span class="dot" aria-hidden="true"></span>${esc(run.msg)}</span><button class="btn ghost" type="button" id="astop">Stop</button>`
        :`<span class="hint">Your notes are sent to an AI service to make the cards. AI can make mistakes, so check each card.</span>`}
      <button class="btn pri" type="submit" id="ago"${run||!words||why?' disabled':''}>Make cards</button>
    </div>
  </form>`;
  tabsWire();
  $('#back').onclick=()=>{if(view.ai)view.ai.stop=true;go({name:'home'})};
  const tx=$('#atx');
  tx.oninput=()=>{view.aiText=tx.value;const w=(tx.value.match(/\S+/g)||[]).length,p=tx.value.trim()?splitNotes(tx.value.slice(0,AI_MAX)).length:0;
    $('#acount').textContent=w?`${w.toLocaleString()} words${p>1?` · read in ${p} parts`:''}${tx.value.length>AI_MAX?' · only the first '+AI_MAX.toLocaleString()+' characters are used':''}`:'';
    $('#ago').disabled=!w||!!why};
  app.querySelectorAll('input[name=aa]').forEach(x=>x.onchange=()=>{view.aiAmt=x.value});
  $('#afile').onchange=async e=>{const f=e.target.files[0];e.target.value='';if(!f)return;
    const v=view;v.aiLoad=true;v.err=null;render();
    try{const t=await readNotesFile(f,LIBS);if(!t.trim())throw new Error('No text found in that file.');
      v.aiText=t;v.aiName=f.name.replace(/\.[^.]+$/,'').replace(/[_-]+/g,' ').trim()}
    catch(err){console.error(err);v.err=err&&err.message||'That file couldn’t be read.'}
    finally{v.aiLoad=false}
    if(view===v)render()};
  if($('#astop'))$('#astop').onclick=()=>{view.ai.stop=true;view.ai.msg='Stopping after this part…';render()};
  $('#af').onsubmit=e=>{e.preventDefault();makeCards()};
}
async function aiError(error){
  try{const j=await error.context.json();if(j&&j.error)return j.error}catch(e){}
  if(error&&/Failed to send|fetch/i.test(error.message||''))return navigator.onLine?'Could not reach the AI service. If this keeps happening, the make-cards function may not be deployed yet.':'You’re offline. AI cards need the internet.';
  return 'Something went wrong making the cards. Try again.';
}
async function makeCards(){
  const text=(view.aiText||'').slice(0,AI_MAX).trim();if(!text||view.ai||!aiReady())return;
  const parts=splitNotes(text),amount=view.aiAmt||'normal',me=view;
  const run=view.ai={msg:parts.length>1?`Reading ${parts.length} parts…`:'Reading your notes… this takes a few seconds',stop:false};
  view.err=null;render();
  // Several parts go to the AI at once (AI_AT_ONCE); cards are put back in the notes' order at the end.
  const res=new Array(parts.length);let next=0,done=0,made=0,failed=null;
  const show=()=>{if(parts.length<2)return;run.msg=`Reading ${parts.length} parts… ${done} done, ${made} card${made===1?'':'s'} so far`;if(view===me&&view.tab==='ai'&&!view.imp)render()};
  const worker=async()=>{
    while(next<parts.length&&!run.stop&&!failed){
      const i=next++;
      const {data,error}=await store.sb.functions.invoke('make-cards',{body:{text:parts[i],amount,part:parts.length>1?`part ${i+1} of ${parts.length}`:''}});
      if(error||!data||!Array.isArray(data.cards)){if(!failed)failed=error?await aiError(error):'The AI sent back no cards. Try again.';return}
      res[i]=data;done++;made+=data.cards.length;show();
    }
  };
  await Promise.all(Array.from({length:Math.min(AI_AT_ONCE,parts.length)},worker));
  const got=[],seen=new Set();let title='';
  for(const data of res){if(!data)continue;
    if(!title&&data.title)title=data.title;
    for(const c of data.cards){const k=cardKey(c.front,c.back);if(!seen.has(k)){seen.add(k);got.push(c)}}
  }
  if(view!==me)return; // left the screen
  view.ai=null;
  if(!got.length){view.err=failed||(run.stop?null:'The AI didn’t find anything to make cards from. Try pasting more of your notes.');render();return}
  if(failed)toast(`Stopped early: ${failed} Showing the ${got.length} cards made so far.`);
  setImp({cards:got,source:'ai'},'',view.aiName||title||'Cards from my notes');
}

function limitsDlg(d){
  const nl=newLim(d),rl=revLim(d),dn=doneToday('newToday',d.id),dr=doneToday('revToday',d.id);
  dialog(`<h3>Daily limits</h3>
    <p class="note" style="margin:0">Choose how many cards <b>${esc(d.name)}</b> shows you each day. Cards you’re in the middle of learning always come back, whatever the limit.</p>
    <label>New cards per day<input type="number" id="ln" min="0" max="9999" step="1" inputmode="numeric" required value="${nl}"></label>
    <label>Reviews per day<input type="number" id="lr" min="0" max="99999" step="1" inputmode="numeric" placeholder="No limit" value="${Number.isFinite(rl)?rl:''}"><span class="hint">Leave empty for no limit. A low limit means reviews pile up, so most people leave this empty.</span></label>
    ${decks.length>1?'<label class="chk"><input type="checkbox" id="lall">Use these limits for all my decks</label>':''}
    <p class="hint" style="margin:0">Today in this deck: ${dn} new card${dn===1?'':'s'} and ${dr} review${dr===1?'':'s'} studied.</p>
    <div class="drow"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn pri" type="submit">Save</button></div>`,
  ()=>{
    const n=Math.round(+$('#ln').value),rv=$('#lr').value.trim(),r=rv===''?null:Math.round(+rv);
    if(!Number.isFinite(n)||n<0||(r!==null&&(!Number.isFinite(r)||r<0))){toast('Use whole numbers, 0 or more');return false}
    touch();const all=$('#lall')&&$('#lall').checked;
    for(const x of all?decks:[d]){x.newPerDay=n;if(r===null)delete x.revPerDay;else x.revPerDay=r;store.put('decks',x)}
    render();toast(all?'Limits saved for all decks':'Limits saved');
  });
}

/* ---------- progress ---------- */
const MON=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],WD=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
const longDate=t=>{const x=new Date(t);return `${WD[x.getDay()]} ${x.getDate()} ${MON[x.getMonth()]}`};
function bestStreak(){
  const ks=Object.keys(stats.days).filter(k=>stats.days[k]>0).sort();let best=0,run=0,prev=null;
  for(const k of ks){const t=new Date(k+'T12:00');run=prev&&Math.round((t-prev)/DAY)===1?run+1:1;best=Math.max(best,run);prev=t}
  return best;
}
function progress(){
  updStreak();
  const now=Date.now(),days=stats.days,right=stats.right||{},s=n=>n===1?'':'s';
  const todayN=days[dayKey()]||0,streak=streakDays(),best=Math.max(bestStreak(),streak);
  let r30=0,ok=0,okOf=0,active=0;
  for(let i=0;i<30;i++){const k=dayKey(now-i*DAY),n=days[k]||0;r30+=n;if(n)active++;if(right[k]!=null&&n){ok+=Math.min(right[k],n);okOf+=n}}
  const pct=okOf?Math.round(ok/okOf*100):null;
  const learned=cards.filter(c=>c.state==='review').length,mature=cards.filter(c=>c.state==='review'&&c.ivl>=21).length;
  const tile=(v,l,sub)=>`<div class="tile"><span class="tv">${v}</span><span class="tl">${l}</span>${sub?`<span class="ts">${sub}</span>`:''}</div>`;

  /* activity heatmap: last 52 weeks, Sunday-first columns */
  const start=new Date(sod());start.setDate(start.getDate()-start.getDay()-51*7);
  let max=0;for(let i=0;i<52*7+7;i++){const v=days[dayKey(+start+i*DAY+3600e3*12)]||0;if(v>max)max=v}
  const lvl=n=>!n?0:Math.min(4,Math.ceil(n/Math.max(1,max)*4));
  let cells='',months='',lastM=-1;
  for(let w=0;w<52;w++){
    const wk=new Date(start);wk.setDate(start.getDate()+w*7);
    if(wk.getMonth()!==lastM&&wk.getDate()<=7){months+=`<span style="grid-column:${w+1}">${MON[wk.getMonth()]}</span>`;lastM=wk.getMonth()}
    for(let d=0;d<7;d++){
      const x=new Date(wk);x.setDate(wk.getDate()+d);const t=+x;
      if(t>now){cells+=`<i class="hm-x" style="grid-column:${w+1};grid-row:${d+1}"></i>`;continue}
      const n=days[dayKey(t)]||0,lab=`${n} card${s(n)} on ${longDate(t)}`;
      cells+=`<i class="l${lvl(n)}" style="grid-column:${w+1};grid-row:${d+1}" data-tip="${lab}" aria-label="${lab}" role="img"></i>`;
    }
  }

  /* forecast: cards due over the next 14 days, all decks */
  const fc=Array(14).fill(0),e0=eod();
  for(const c of cards){if(c.state==='new')continue;
    const i=c.due<=e0?0:Math.ceil((c.due-e0)/DAY);if(i<14)fc[i]++}
  const fmax=Math.max(1,...fc),top=fc.indexOf(Math.max(...fc));
  const bars=fc.map((n,i)=>{const t=sod()+i*DAY+DAY/2,lab=i===0?'Today':i===1?'Tomorrow':longDate(t);
    return `<div class="fb" data-tip="${n} card${s(n)} due ${i<2?lab.toLowerCase():'on '+lab}" aria-label="${n} due ${lab}" role="img">
      <span class="fv">${(i===0||i===top)&&n?n:''}</span><span class="bar-in" style="height:${n?Math.max(3,n/fmax*100):0}%"></span>
      <span class="fx">${i===0?'Today':i%2?'':WD[new Date(t).getDay()].slice(0,2)}</span></div>`}).join('');
  const wk=fc.slice(0,7).reduce((a,b)=>a+b,0);

  /* each deck: how much of it you know */
  const deckRows=decks.slice().sort((a,b)=>a.created-b.created).map(d=>{
    const cs=cards.filter(c=>c.deck===d.id),t=cs.length;
    const b={mature:0,young:0,learn:0,new:0};
    for(const c of cs){if(c.state==='new')b.new++;else if(c.state==='review')b[c.ivl>=21?'mature':'young']++;else b.learn++}
    const seg=(k,l)=>b[k]?`<span class="sg sg-${k}" style="flex:${b[k]}" data-tip="${b[k]} ${l}" aria-label="${b[k]} ${l}" role="img"></span>`:'';
    const known=t?Math.round((b.mature+b.young)/t*100):0;
    return `<li class="pd"><div class="pd-n"><span class="tab" style="--c:${esc(d.color)}"></span><button class="deck-n" data-browse="${esc(d.id)}" type="button">${esc(d.name)}</button></div>
      <div class="pd-bar">${t?seg('mature','well known')+seg('young','learned recently')+seg('learn','still learning')+seg('new','not studied yet'):'<span class="sg sg-empty"></span>'}</div>
      <div class="pd-v"><b>${known}%</b> learned<small>${t} card${s(t)} · ${newLim(d)} new a day</small></div></li>`}).join('');

  /* the cards you forget most */
  const hard=cards.filter(c=>(c.lapses||0)>0).sort((a,b)=>b.lapses-a.lapses||a.ease-b.ease).slice(0,6);

  app.innerHTML=`<div class="st-top"><button class="btn ghost" id="back" type="button">All decks</button><h2>Your progress</h2></div>
  <div class="tiles">
    ${tile(todayN,'reviewed today')}
    ${tile(streak,`day streak`,`Best ${best} day${s(best)}`)}
    ${tile(r30,'reviews in 30 days',`On ${active} of 30 days`)}
    ${tile(pct==null?'–':pct+'%','remembered',pct==null?'Shows after your next review':'Answers other than Again, last 30 days')}
    ${tile(learned,`card${s(learned)} learned`,`${mature} well known (3+ weeks)`)}
  </div>
  <section class="pg"><div class="pg-h"><h3>Study days</h3><span class="legend">Less<i class="l0"></i><i class="l1"></i><i class="l2"></i><i class="l3"></i><i class="l4"></i>More</span></div>
    <div class="hm-scroll" id="hms"><div class="hm-months">${months}</div><div class="hm">${cells}</div></div></section>
  <section class="pg"><div class="pg-h"><h3>Coming up</h3><span class="hint">${wk} card${s(wk)} due in the next 7 days</span></div>
    <div class="fcast">${bars}</div></section>
  <section class="pg"><div class="pg-h"><h3>Decks</h3><span class="legend"><i class="sg-mature"></i>Well known<i class="sg-young"></i>Learned<i class="sg-learn"></i>Learning<i class="sg-new"></i>New</span></div>
    ${deckRows?`<ul class="pdl">${deckRows}</ul>`:'<div class="empty">No decks yet.</div>'}</section>
  <section class="pg"><div class="pg-h"><h3>Cards you forget most</h3></div>
    ${hard.length?`<div class="list">${hard.map(c=>`<button class="item" data-id="${esc(c.id)}" type="button"><span class="f">${esc(c.front.replace(/\n/g,' '))}</span><span class="b">${esc((deckOf(c.deck)||{}).name||'')}</span><span class="d">Forgot ${c.lapses}×</span></button>`).join('')}</div><p class="note">Tap a card to reword it. Cards that keep slipping are often too long or too alike to another card.</p>`
      :'<div class="empty">Nothing yet. Cards you press Again on after learning them will show up here.</div>'}</section>`;
  $('#back').onclick=()=>go({name:'home'});
  app.querySelectorAll('.item').forEach(b=>b.onclick=()=>editCard(cards.find(c=>c.id===b.dataset.id)));
  const hs=$('#hms');hs.scrollLeft=hs.scrollWidth;
}

/* hover labels for charts */
const tip=document.createElement('div');tip.id='tip';tip.setAttribute('aria-hidden','true');document.body.appendChild(tip);
app.addEventListener('pointerover',e=>{const t=e.target.closest('[data-tip]');if(!t){tip.classList.remove('on');return}
  tip.textContent=t.dataset.tip;const r=t.getBoundingClientRect();
  tip.style.left=Math.min(innerWidth-90,Math.max(90,r.left+r.width/2))+'px';tip.style.top=r.top+'px';tip.classList.add('on')});
app.addEventListener('pointerleave',()=>tip.classList.remove('on'));
addEventListener('scroll',()=>tip.classList.remove('on'),{passive:true});

/* ---------- misc ---------- */
let tt;function toast(m){const t=$('#toast');t.textContent=m;t.classList.add('on');clearTimeout(tt);tt=setTimeout(()=>t.classList.remove('on'),2200)}
app.addEventListener('click',e=>{const s=e.target.closest('[data-study]'),b=e.target.closest('[data-browse]');
  if(s)go({name:'study',deck:s.dataset.study});else if(b)go({name:'browse',deck:b.dataset.browse})});
$('#home').onclick=()=>{if(view.name!=='login'&&view.name!=='loading')go({name:'home'})};
$('#nav-add').onclick=()=>{const d=view.deck||(decks[0]&&decks[0].id);if(!d){go({name:'home'});toast('Create a deck first');return}go({name:'browse',deck:d,adding:true})};
$('#nav-prog').onclick=()=>{if(view.name!=='login'&&view.name!=='loading')go({name:'progress'})};
$('#nav-imp').onclick=()=>{if(view.name!=='login'&&view.name!=='loading')importDlg(view.deck)};
initMusic({toast,async search(q,source){
  if(!store.sb)throw new Error('Search needs the Flashz account service, which isn’t set up for this copy. Paste a link instead.');
  if(!store.user)throw new Error('Sign in or continue as a guest to search for music.');
  if(!navigator.onLine)throw new Error('You’re offline. Music search needs the internet.');
  const {data,error}=await store.sb.functions.invoke('music-search',{body:{q,source}});
  if(error){let m='';try{const j=await error.context.json();m=j&&j.error}catch(e){}
    throw new Error(m||(/Failed to send|fetch/i.test(error.message||'')?'Couldn’t reach music search. The music-search function may not be set up yet.':'Search didn’t work. Try again.'))}
  return (data&&data.items)||[]}});
document.addEventListener('keydown',e=>{
  if(view.name!=='study'||dlg.open||(e.target.closest&&e.target.closest('input,textarea,select'))||e.metaKey||e.ctrlKey||e.altKey)return;
  if(e.key===' '||e.key==='Enter'){if(!view.card)return;e.preventDefault();if(!view.shown)reveal();else answer(3)}
  else if(/^[1-4]$/.test(e.key)&&view.shown)answer(+e.key);
  else if(e.key==='z'||e.key==='Z')doUndo();
  else if((e.key==='e'||e.key==='E')&&view.card)editCard(view.card);
});
addEventListener('dragover',e=>{if(e.dataTransfer&&[...e.dataTransfer.types].includes('Files'))e.preventDefault()});
addEventListener('drop',e=>{const f=e.dataTransfer&&e.dataTransfer.files[0];if(!f)return;e.preventDefault();
  if(view.name==='login'||view.name==='loading'||dlg.open)return;
  if(/\.json$/i.test(f.name)){importBackup(f);return}
  if(view.name!=='import')go({name:'import',deck:view.deck||null});readImport(f)});
setInterval(()=>{if(view.name==='progress')return;if(view.name==='home')home();else if(view.name==='study'&&!view.card)study()},60000);

/* ---------- dotted globe background: simplified coastlines as [lon,lat] ---------- */
const LAND=[
 /* North America */[[-168,66],[-162,70],[-156,71.5],[-140,70],[-128,70],[-115,68],[-95,72],[-85,70],[-80,63],[-94,59],[-92,57],[-82,55],[-79,52],[-77,60],[-70,59],[-64,60],[-61,56],[-56,52],[-60,47],[-66,44],[-70,42],[-74,40],[-76,35],[-81,31],[-80,26],[-81,25],[-83,29],[-90,30],[-97,28],[-97,22],[-94,18],[-91,19],[-87,21],[-88,16],[-84,15],[-83,10],[-79,9],[-78,7],[-80,8],[-86,12],[-92,14],[-96,16],[-105,20],[-106,23],[-110,24],[-112,29],[-115,30],[-114,32],[-117,32],[-121,35],[-124,40],[-124,46],[-125,49],[-130,54],[-134,58],[-140,60],[-148,60],[-153,57],[-158,56],[-164,54],[-158,58],[-162,60],[-166,62],[-165,65]],
 /* Greenland */[[-73,78],[-60,82],[-35,83.5],[-20,82],[-18,76],[-22,70],[-30,68],[-40,65],[-43,60],[-48,61],[-52,65],[-54,69],[-58,75],[-68,76]],
 /* Baffin */[[-90,73],[-80,73.7],[-68,70.5],[-62,66.6],[-65,62.5],[-72,63],[-77,65],[-85,68.5]],
 /* Victoria Is. */[[-118,69],[-102,68],[-100,73],[-117,73]],
 /* Cuba */[[-85,21.9],[-82,23.1],[-77,22],[-74.2,20.2],[-77.7,19.9],[-80,21.8]],
 /* Hispaniola */[[-74.4,18.4],[-72.8,19.9],[-68.4,18.6],[-71,17.6]],
 /* South America */[[-80,9],[-75,11],[-72,12],[-64,10.5],[-60,8],[-52,5],[-50,0],[-44,-2],[-38,-4],[-35,-7],[-35,-9],[-39,-13],[-39,-18],[-41,-22],[-45,-24],[-48,-27],[-50,-30],[-53,-34],[-57,-36],[-57,-38],[-62,-39],[-65,-42],[-67,-46],[-66,-48],[-69,-51],[-68,-54],[-72,-54],[-75,-50],[-74,-44],[-73,-38],[-71,-30],[-70,-20],[-71,-17],[-76,-14],[-79,-8],[-81,-5],[-80,-1],[-80,2],[-77,4],[-77,8]],
 /* Eurasia */[[-9,37],[-9,43],[-2,43.5],[-1,46],[-4.5,48],[-1,49.5],[2,51],[5,53],[8,54],[8,57],[10,57.5],[10.5,54.5],[13,54.5],[19,54.5],[21,57],[24,57.5],[23.5,59],[29,60],[23,60.5],[21,63],[25,65.5],[21,65.8],[17,62],[18,60],[16,56],[12.5,56],[11,59],[6,58],[5,62],[11,64],[15,68],[20,70],[28,71],[33,69.5],[41,67],[44,68.5],[54,68.5],[60,69.5],[68,69],[73,72],[80,73],[87,75],[100,77.5],[106,77],[113,73.5],[130,71],[140,72],[150,71],[160,69.5],[170,70],[180,69],[180,65],[178,64],[172,61],[163,60],[162,57],[156,51],[156,57],[160,61],[154,59],[143,59],[137,54],[141,53],[140,48],[135,43],[130,42.5],[129,36],[126.5,34.5],[126,38],[124.5,40],[121,40.5],[122,37],[119,37],[120,34.5],[122,31],[121.5,28],[119,25],[116,22.5],[111,21.5],[108,21.5],[106,19],[109,13],[109,11.5],[105,8.6],[103,10],[100.5,13],[99.5,10],[100.5,7],[103,5],[104,1.3],[101,3],[98.5,8],[98.5,14],[97.5,17],[94,16],[94,19],[92,21],[90,22],[87,21.5],[86,19.5],[80,15.5],[80,10],[77,8],[73,16],[72.5,21],[70,22],[67,24.5],[62,25],[57,25.7],[56.5,27],[52,27.5],[50,30],[48,30],[50,26],[51.5,24],[56,24.5],[56.5,24],[59.5,22.5],[58,20],[55,17],[52,16],[43.5,12.7],[42.8,15],[39,21],[35,28],[34.5,29.5],[34.5,31.5],[35.5,35],[36,36.8],[32,36.2],[29,36.6],[26.5,38.5],[26.3,40.2],[29,41],[28,42],[28,43.5],[29.6,45],[33,46],[36.5,45.3],[38,47],[39.5,47],[37.5,44.5],[40,43],[41.5,41.5],[36,41.6],[33,42],[30,41.1],[26,40.8],[24,40.5],[23,39],[24,38],[22.5,36.5],[21,38],[19.5,40],[19.5,42],[16,43.5],[13.7,45.5],[12.3,45],[14,42.5],[16,41.5],[18.5,40.2],[16.5,39],[15.7,38],[16,40],[14,41],[12,42],[10.5,43],[8.8,44.4],[6,43],[3,43.2],[3.2,42],[0.8,41],[-0.3,39.5],[0,38.5],[-2,36.8],[-5.5,36],[-7.5,37.2]],
 /* Britain */[[-5.7,50],[1.4,51.2],[1.7,52.7],[0,53.5],[-1.5,55],[-2,57.5],[-3.2,58.6],[-5,58.6],[-6.2,56.5],[-5,55],[-3,54],[-4.8,52.8],[-5.3,51.7]],
 /* Ireland */[[-6,52],[-6,54.3],[-7.5,55.3],[-10,54],[-10.5,51.8]],
 /* Iceland */[[-24,65.5],[-22,66.4],[-16,66.5],[-13.5,65],[-18,63.4],[-22.5,63.8]],
 /* Svalbard */[[11,79],[17,80.2],[27,80.2],[22,77.5],[16,76.5]],
 /* Novaya Zemlya */[[52,71.5],[56,73.5],[60,76.5],[68,76.8],[57,74.3],[55,71.3]],
 /* Sakhalin */[[142,46],[143.5,46.5],[143,53],[143,54.3],[142,54],[141.8,49]],
 /* Honshu */[[130,31],[131.5,31.5],[132,33.8],[135,33.5],[136.8,34.3],[139.8,35],[141,36],[142,39.5],[141.5,41.4],[140,40.5],[139.5,38],[136.8,37.3],[133,35.5],[130.9,34]],
 /* Hokkaido */[[140,41.5],[141.5,42.5],[143.3,42],[145.5,43.3],[142,45.5],[141.5,44]],
 /* Taiwan */[[120.2,22.6],[121.9,25],[121,22]],
 /* Luzon */[[120,18.5],[122.2,18.5],[122,16],[124,13.8],[123,13],[120.6,14.5],[119.8,16.3]],
 /* Mindanao */[[122,7],[124,8.2],[126.5,7.5],[126,6.2],[125.4,5.6],[124,6.3]],
 /* Sri Lanka */[[79.8,8],[80.3,9.8],[81.9,7.4],[81,6]],
 /* Sumatra */[[95.3,5.6],[98,4],[103,-1],[106,-5.8],[104.5,-5.9],[101,-3],[98.5,1.5]],
 /* Java */[[105.2,-6.8],[106,-6],[111,-6.4],[114.5,-7.7],[114.5,-8.7],[108,-7.8]],
 /* Borneo */[[109,1.5],[111,2.8],[114,4.6],[116,6.9],[119,5],[118,1],[117.5,-1],[116,-3.8],[114.5,-3.5],[110.5,-3],[109.5,-1]],
 /* Sulawesi */[[119,-5.5],[120.5,-5.5],[121,-2],[124.5,1.2],[120.5,0.8],[119,-1]],
 /* New Guinea */[[131,-1],[134,-0.8],[138,-1.6],[141,-2.6],[145,-4.5],[147.5,-6],[150,-10.5],[146,-8.2],[143.5,-9],[141,-9.2],[138,-8.3],[137.5,-5],[134,-3.5],[132,-2.5]],
 /* Africa */[[-17,21],[-16,24],[-13,27.5],[-9.5,30],[-9,32.5],[-6,35.8],[-2,35],[3,36.8],[10,37.3],[11,35],[10,34],[11.5,33],[15,32.3],[20,30.5],[20,32],[23,32.7],[29,30.8],[32,31.3],[34.5,31.3],[32.5,29.8],[33.5,27],[35,24],[37,21],[38.5,18],[39.5,15.5],[43,12.5],[44,11],[51,11.8],[51,10],[48,5],[45,1.5],[41,-2],[39.5,-5],[39.5,-8],[40.5,-10.5],[40.5,-15],[37,-17.5],[35,-20],[35.5,-24],[32.8,-26],[32,-29],[30,-31.5],[27,-33.8],[22,-34],[18.5,-34.2],[18,-31],[15.5,-27],[14.5,-23],[12,-18],[11.8,-14],[13.5,-11],[12,-6],[9,-1],[9.5,4],[6,4.3],[2,6.3],[-2,4.8],[-7.5,4.4],[-11,6.8],[-13.5,9.5],[-15,11],[-17.3,14.7],[-16,18]],
 /* Madagascar */[[44,-25],[47,-25],[50.5,-15.5],[49.5,-12],[48,-13.5],[44,-17]],
 /* Australia */[[114,-22],[114,-26],[115,-34],[118,-35],[123,-34],[129,-31.5],[134,-32.5],[137.5,-35.5],[140,-38],[144,-38.5],[147,-38.5],[150,-37.5],[151.5,-33],[153.5,-28],[153,-25],[149,-20.5],[146,-18],[145.5,-15],[142.5,-10.7],[141.5,-13],[141.5,-17],[139.5,-17.5],[136,-15],[137,-12],[133,-11.5],[130,-12.5],[129,-15],[125.5,-14],[122,-17.5],[120,-20]],
 /* Tasmania */[[145,-41],[148.3,-41],[147.5,-43.5],[146,-43.5]],
 /* NZ north */[[172.6,-34.5],[178.5,-37.6],[177,-39.5],[174.8,-41.4],[173.8,-39.3]],
 /* NZ south */[[172.7,-40.5],[174.3,-41.7],[171,-45.5],[169,-46.6],[166.5,-46],[168,-44],[171.5,-41.8]]
].map(p=>{let a=180,b=-180,c=90,d=-90;for(const [x,y] of p){a=Math.min(a,x);b=Math.max(b,x);c=Math.min(c,y);d=Math.max(d,y)}return {p,a,b,c,d}});
function inPoly(lo,la,P){if(lo<P.a||lo>P.b||la<P.c||la>P.d)return false;const p=P.p;let c=false;for(let i=0,j=p.length-1;i<p.length;j=i++){const xi=p[i][0],yi=p[i][1],xj=p[j][0],yj=p[j][1];if((yi>la)!==(yj>la)&&lo<(xj-xi)*(la-yi)/(yj-yi)+xi)c=!c}return c}
const isLand=(lo,la)=>la<-71||(la<-63&&lo>-67&&lo<-57)||LAND.some(P=>inPoly(lo,la,P));
const gl={c:null,x:null,w:0,h:0,on:true,reduced:false,last:0,rot:-1.2,cl:null,sl:null,lo:null,mx:-9999,my:-9999,mt:-1e9,moving:false};
function globeInit(){
  try{gl.on=localStorage.getItem('lumen.globe')!=='off'}catch(e){}
  const cl=[],sl=[],lo=[],step=1.6,D=Math.PI/180;
  for(let la=-86;la<=86;la+=step){const n=Math.max(1,Math.round(360*Math.cos(la*D)/step));for(let k=0;k<n;k++){const l=-180+(k+.5)*360/n;if(isLand(l,la)){cl.push(Math.cos(la*D));sl.push(Math.sin(la*D));lo.push(l*D)}}}
  gl.cl=new Float32Array(cl);gl.sl=new Float32Array(sl);gl.lo=new Float32Array(lo);
  gl.c=$('#ink');gl.x=gl.c.getContext('2d');gl.reduced=matchMedia('(prefers-reduced-motion: reduce)').matches;
  const rs=()=>{const d=Math.min(2,window.devicePixelRatio||1);gl.w=innerWidth;gl.h=innerHeight;gl.c.width=gl.w*d;gl.c.height=gl.h*d;gl.x.setTransform(d,0,0,d,0,0);globeDraw()};
  addEventListener('resize',rs);rs();
  if(!gl.reduced){
    addEventListener('pointermove',e=>{gl.mx=e.clientX;gl.my=e.clientY;if(gl.R&&Math.hypot(e.clientX-gl.cx,e.clientY-gl.cy)<gl.R+30)gl.mt=performance.now()},{passive:true});
    requestAnimationFrame(globeLoop);
  }
}
function globeLoop(t){
  requestAnimationFrame(globeLoop);
  if(t-gl.last<30)return;const dt=Math.min(.1,(t-gl.last)/1000);gl.last=t;
  gl.rot+=dt*.07;globeDraw(dt,t);
}
function globeDraw(dt=0,now=performance.now()){
  const x=gl.x;x.clearRect(0,0,gl.w,gl.h);if(!gl.on)return;
  const small=gl.w<760,R=small?Math.min(gl.w*.6,gl.h*.4):Math.min(gl.h*.44,gl.w*.33),cx=small?gl.w*.5:gl.w*.74,cy=small?gl.h*.64:gl.h*.56;
  gl.cx=cx;gl.cy=cy;gl.R=R;
  const ct=Math.cos(.38),st=Math.sin(.38),k=view.name==='study'?.45:1,B=6,s=small?1.4:1.8;
  const n=gl.lo.length;if(!gl.ox){gl.ox=new Float32Array(n);gl.oy=new Float32Array(n);gl.vx=new Float32Array(n);gl.vy=new Float32Array(n);gl.pt=new Float64Array(n).fill(-1e9)}
  const ox=gl.ox,oy=gl.oy,vx=gl.vx,vy=gl.vy,pt=gl.pt,since=now-gl.mt;
  const push=dt>0&&since<450,live=dt>0&&(push||gl.moving),fr=Math.pow(.9,dt*60),PR=small?80:115,PR2=PR*PR,mx=gl.mx,my=gl.my;
  let moving=false;
  const front=Array.from({length:B},()=>new Path2D()),back=new Path2D();
  for(let i=0;i<n;i++){
    const lo=gl.lo[i]+gl.rot,cl=gl.cl[i],X=cl*Math.sin(lo),Y=gl.sl[i],Z=cl*Math.cos(lo),Y2=Y*ct-Z*st,Z2=Y*st+Z*ct;
    let sx=cx+R*X,sy=cy-R*Y2;
    if(live){
      if(push&&Z2>0){const dx=sx+ox[i]-mx,dy=sy+oy[i]-my,d2=dx*dx+dy*dy;
        if(d2<PR2){const d=Math.sqrt(d2)||1,p=(1-d/PR)*2600*dt,j=(Math.random()-.5)*.8;vx[i]+=(dx/d+j*dy/d)*p;vy[i]+=(dy/d-j*dx/d)*p;pt[i]=now}}
      const home=now-pt[i]>2000;
      if(home){vx[i]-=ox[i]*16*dt;vy[i]-=oy[i]*16*dt}
      vx[i]*=fr;vy[i]*=fr;ox[i]+=vx[i]*dt;oy[i]+=vy[i]*dt;
      if(home&&Math.abs(ox[i])+Math.abs(oy[i])<.15&&Math.abs(vx[i])+Math.abs(vy[i])<.5){ox[i]=oy[i]=vx[i]=vy[i]=0}
      if(ox[i]||oy[i])moving=true;
    }
    sx+=ox[i];sy+=oy[i];
    if(Z2>0)front[Math.min(B-1,(Z2*B)|0)].rect(sx-s/2,sy-s/2,s,s);else back.rect(sx-.5,sy-.5,1,1);
  }
  if(dt>0)gl.moving=moving;
  x.fillStyle=`rgba(255,255,255,${.06*k})`;x.fill(back);
  for(let b=0;b<B;b++){x.fillStyle=`rgba(255,255,255,${(.08+.3*(b+1)/B)*k})`;x.fill(front[b])}
  x.beginPath();x.arc(cx,cy,R+1,0,Math.PI*2);x.strokeStyle=`rgba(255,255,255,${.12*k})`;x.lineWidth=1;x.stroke();
}
function globeToggle(){gl.on=!gl.on;try{localStorage.setItem('lumen.globe',gl.on?'on':'off')}catch(e){}globeDraw();if(view.name==='home')home()}


globeInit();
/* ---------- sign-in page ---------- */
const ICON_G='<svg viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/><path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/><path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/><path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/></svg>';
const PNAME={google:'Google'};
function login(){
  document.body.classList.add('gate');
  app.innerHTML=`<section class="gate-card">
    <div class="gate-mark" aria-hidden="true"><i></i><i></i></div>
    <h1>Welcome to Flashz</h1>
    <p class="gate-sub">Sign in to keep your cards backed up and study on any device.</p>
    <div class="gate-btns">
      <button class="btn sso" type="button" data-p="google">${ICON_G}Continue with Google</button>
    </div>
    <div class="or"><span>or use your email</span></div>
    <div id="gmail"></div>
    <button class="linkbtn" id="guest" type="button">Continue without an account</button>
    <p class="fine">Without an account your cards stay tied to this browser. You can add an email later.</p>
    <p class="fine"><a href="${import.meta.env.BASE_URL}privacy.html">Privacy policy</a></p>
  </section>`;
  emailForm();
  app.querySelectorAll('.sso').forEach(b=>b.onclick=async()=>{
    const p=b.dataset.p;
    if(store.providers&&!store.providers[p]){toast(`${PNAME[p]} sign-in isn’t switched on yet.`);return}
    b.disabled=true;
    const {error}=await store.sb.auth.signInWithOAuth({provider:p,options:{redirectTo:HOME}});
    if(error){b.disabled=false;toast(error.message)}
  });
  $('#guest').onclick=async()=>{
    const b=$('#guest');b.disabled=true;
    try{await enter(await store.guest())}catch(e){b.disabled=false;toast('Could not continue without an account. Try signing in instead.')}
  };
  const q=new URLSearchParams(location.search+'&'+location.hash.slice(1));
  if(q.get('error_description')){toast(q.get('error_description').replace(/\+/g,' '));history.replaceState(null,'',location.pathname)}
}
function emailForm(){
  const box=$('#gmail');
  box.innerHTML=`<form class="gate-email" id="lf"><label class="sr" for="lem">Email</label><input type="email" id="lem" autocomplete="email" required placeholder="you@example.com"><button class="btn pri" type="submit">Email me a sign-in link</button></form>`;
  $('#lf').onsubmit=async e=>{e.preventDefault();
    const v=$('#lem').value.trim(),b=$('#lf button');if(!v)return;b.disabled=true;b.textContent='Sending…';
    const {error}=await store.sb.auth.signInWithOtp({email:v,options:{emailRedirectTo:HOME}});
    if(error){b.disabled=false;b.textContent='Email me a sign-in link';toast(error.message);return}
    box.innerHTML=`<div class="sent" role="status"><b>Check your inbox</b><span>We sent a sign-in link to ${esc(v)}. Open it on this device and you’ll be signed in.</span><button class="linkbtn" type="button" id="lagain">Use a different email</button></div>`;
    $('#lagain').onclick=emailForm;
  };
}

let entered=false;
async function enter(session){
  if(entered)return;entered=true;
  document.body.classList.remove('gate');
  if(location.hash||location.search)history.replaceState(null,'',location.pathname);
  view={name:'loading'};render();
  if(session)await Promise.race([store.start(session),new Promise(r=>setTimeout(r,4000))]);
  if(!decks.length&&!stats.seeded)loadSamples();
  view={name:'home'};render();
  if(store.failed)toast('This browser is blocking storage. Export a backup before closing.');
}
async function boot(){
  await store.init();
  if(!(SB_URL&&SB_KEY))return enter(null);
  let session=null;
  try{session=await store.auth()}catch(e){console.warn('backup unavailable',e);store.state='error';return enter(null)}
  if(!session){
    let guest=false;try{guest=!!(await idb.meta.get('guest'))?.v}catch(e){}
    if(guest){try{session=await store.guest()}catch(e){console.warn(e)}}
    if(!session){view={name:'login'};render();return}
  }
  enter(session);
}
boot();
