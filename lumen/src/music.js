/* Music drawer: paste a Spotify or YouTube Music link and it plays in a panel at the side.
   The drawer lives outside #app, so the player keeps going while the screens change.
   The player is only loaded once the drawer is first opened, so Spotify and YouTube
   are not contacted for people who never use it. */
const KEY='lumen.music';
// Spotify's developer rules (Dec 2026) don't allow search for a public site without Business access,
// so the Spotify tab only takes pasted links. Flip this to true if that changes.
const SEARCHABLE={spotify:false,youtube:true};
const NOTE='<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true"><path d="M9 18.5a3 3 0 1 1-2-2.83V5.2l12-2.7v13a3 3 0 1 1-2-2.83V7.1L9 8.9z" fill="currentColor"/></svg>';

/* Turn a pasted link into an embed. Returns null if it isn't one we know. */
export function parseMusic(raw){
  const s=String(raw||'').trim();
  let m=s.match(/^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]+)/);
  if(m)return spotify(m[1],m[2]);
  let u;try{u=new URL(/^https?:\/\//i.test(s)?s:'https://'+s)}catch(e){return null}
  const host=u.hostname.replace(/^www\.|^m\./,'');
  if(host==='open.spotify.com'){
    m=u.pathname.match(/\/(track|album|playlist|artist|episode|show)\/([A-Za-z0-9]+)/);
    return m?spotify(m[1],m[2]):null;
  }
  const id=x=>x&&/^[\w-]+$/.test(x)?x:null;
  let list=id(u.searchParams.get('list')),vid=null;
  if(host==='youtu.be')vid=id(u.pathname.slice(1));
  else if(host==='youtube.com'||host==='music.youtube.com'){
    if(u.pathname==='/watch')vid=id(u.searchParams.get('v'));
    else{m=u.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]+)/);if(m)vid=m[1]}
  }else return null;
  if(!list&&!vid)return null;
  const base='https://www.youtube-nocookie.com/embed/';
  const src=vid?base+vid+(list?'?list='+list:''):base+'videoseries?list='+list;
  return{kind:'youtube',label:list?'YouTube playlist':'YouTube',src,tall:true};
}
function spotify(type,id){
  return{kind:'spotify',label:'Spotify '+type,src:`https://open.spotify.com/embed/${type}/${id}?utm_source=generator&theme=0`,tall:type!=='track'&&type!=='episode'};
}

function load(){try{return JSON.parse(localStorage.getItem(KEY)||'null')||{}}catch(e){return{}}}
function save(o){try{localStorage.setItem(KEY,JSON.stringify(o))}catch(e){}}

export function initMusic({toast,search}={}){
  const st=Object.assign({url:'',recent:[],source:'youtube'},load());
  // Recent used to be a list of links; now each is {url,title,img}.
  st.recent=(st.recent||[]).map(r=>typeof r==='string'?{url:r,title:r.replace(/^https?:\/\/(www\.)?/,'')}:r).filter(r=>r&&parseMusic(r.url));
  const btn=document.createElement('button');
  btn.type='button';btn.className='btn ghost mu-btn';btn.id='nav-music';
  btn.setAttribute('aria-label','Music');btn.setAttribute('aria-expanded','false');btn.setAttribute('aria-controls','music');
  btn.title='Music';btn.innerHTML=NOTE;
  document.querySelector('.top nav').append(btn);

  const box=document.createElement('aside');
  box.id='music';box.className='mu';box.setAttribute('aria-label','Music');box.inert=true;
  box.innerHTML=`<div class="mu-h"><h2>Music</h2><button type="button" class="mu-x" aria-label="Close music">×</button></div>
<div class="mu-src" role="radiogroup" aria-label="Search in">
<button type="button" role="radio" data-src="spotify">Spotify</button><button type="button" role="radio" data-src="youtube">YouTube</button></div>
<form class="mu-f" role="search"><label class="sr" for="mu-in">Search for music or paste a link</label>
<input id="mu-in" type="search" enterkeyhint="search" autocomplete="off" spellcheck="false" placeholder="Search or paste a link">
<button class="btn pri" type="submit">Go</button></form>
<div class="mu-res" id="mu-res" aria-live="polite"></div>
<div class="mu-p" id="mu-p"></div>
<div class="mu-r" id="mu-r"></div>
<p class="mu-n">Spotify plays full songs if you're signed in to Spotify in this browser, otherwise 30-second previews. YouTube Music plays through YouTube.</p>`;
  document.body.append(box);
  const inp=box.querySelector('#mu-in'),player=box.querySelector('#mu-p'),rec=box.querySelector('#mu-r'),res=box.querySelector('#mu-res');
  const srcBtns=[...box.querySelectorAll('[data-src]')];
  let started=false,seq=0;

  function setSource(v){
    st.source=v==='youtube'?'youtube':'spotify';save(st);
    srcBtns.forEach(b=>{const on=b.dataset.src===st.source;b.setAttribute('aria-checked',String(on));b.tabIndex=on?0:-1});
    inp.placeholder=SEARCHABLE[st.source]?'Search or paste a link':'Paste a Spotify link';
    if(!SEARCHABLE[st.source])res.innerHTML='';
  }
  srcBtns.forEach(b=>{b.onclick=()=>{setSource(b.dataset.src);if(inp.value.trim()&&!parseMusic(inp.value)&&SEARCHABLE[st.source])find(inp.value.trim());else inp.focus()};
    b.onkeydown=e=>{if(/^Arrow(Left|Right|Up|Down)$/.test(e.key)){e.preventDefault();const o=srcBtns.find(x=>x!==b);setSource(o.dataset.src);o.focus()}}});
  setSource(st.source);

  function show(url){
    const e=parseMusic(url);
    if(!e){player.innerHTML='<div class="mu-empty">Search for a playlist, album or song, or paste a Spotify or YouTube Music link.</div>';player.className='mu-p';btn.classList.remove('on');return}
    player.className='mu-p'+(e.tall?' tall':'')+' '+e.kind;
    player.innerHTML='';
    const f=document.createElement('iframe');
    f.src=e.src;f.title=e.label+' player';f.loading='lazy';
    f.allow='autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture';
    f.referrerPolicy='strict-origin-when-cross-origin';
    player.append(f);btn.classList.add('on');
  }
  const row=(it,cls,onclick)=>{
    const e=parseMusic(it.url),b=document.createElement('button');b.type='button';b.className=cls;
    b.innerHTML=`${it.img?'<img alt="" loading="lazy" referrerpolicy="no-referrer">':`<i class="${e?e.kind:''}"></i>`}<span><b></b>${it.sub?'<small></small>':''}</span>`;
    if(it.img)b.querySelector('img').src=it.img;
    b.querySelector('b').textContent=it.title;if(it.sub)b.querySelector('small').textContent=it.sub;
    b.title=it.title;b.onclick=onclick;return b;
  };
  function recent(){
    rec.innerHTML='';
    const others=st.recent.filter(r=>r.url!==st.url);
    if(!others.length)return;
    const h=document.createElement('span');h.className='mu-rh';h.textContent='Recent';rec.append(h);
    others.forEach(r=>rec.append(row(r,'mu-ri',()=>use(r))));
  }
  function use(it){
    if(typeof it==='string')it={url:it,title:it.replace(/^https?:\/\/(www\.)?/,'')};
    const keep={url:it.url,title:it.title};if(it.img)keep.img=it.img;
    st.url=it.url;st.recent=[keep,...st.recent.filter(r=>r.url!==it.url)].slice(0,5);save(st);
    inp.value='';res.innerHTML='';show(it.url);recent();
  }
  async function find(q){
    const my=++seq,source=st.source;
    res.innerHTML='<div class="mu-msg">Searching…</div>';
    if(!search){res.innerHTML='<div class="mu-msg">Search isn’t available here. Paste a link instead.</div>';return}
    try{
      const items=await search(q,source);if(my!==seq)return;
      res.innerHTML='';
      if(!items.length){res.innerHTML=`<div class="mu-msg">Nothing found on ${source==='youtube'?'YouTube':'Spotify'}. Try other words.</div>`;return}
      const close=document.createElement('button');close.type='button';close.className='mu-rx';close.textContent='Hide results';
      close.onclick=()=>{res.innerHTML='';inp.focus()};
      const list=document.createElement('div');list.className='mu-list';
      items.forEach(it=>list.append(row(it,'mu-it',()=>use(it))));
      res.append(list,close);
    }catch(err){if(my!==seq)return;
      const d=document.createElement('div');d.className='mu-msg err';d.textContent=err&&err.message||'Search didn’t work. Try again.';res.replaceChildren(d)}
  }
  function open(on){
    box.classList.toggle('open',on);box.inert=!on;btn.setAttribute('aria-expanded',String(on));
    document.body.classList.toggle('mu-open',on);
    if(on){if(!started){started=true;show(st.url);recent()}if(!st.url)setTimeout(()=>inp.focus(),200)}
    else if(box.contains(document.activeElement))btn.focus();
  }
  box.querySelector('form').onsubmit=ev=>{ev.preventDefault();
    const v=inp.value.trim();if(!v)return;
    if(parseMusic(v)){use(v);return}
    if(/^(https?:\/\/|spotify:)/i.test(v)){toast&&toast("That link isn't from Spotify or YouTube Music");return}
    if(!SEARCHABLE[st.source]){const d=document.createElement('div');d.className='mu-msg';d.textContent='Spotify search isn’t available. Paste a Spotify link here, or switch to YouTube to search.';res.replaceChildren(d);return}
    find(v)};
  btn.onclick=()=>open(!box.classList.contains('open'));
  box.querySelector('.mu-x').onclick=()=>open(false);
  addEventListener('keydown',ev=>{if(ev.key==='Escape'&&box.classList.contains('open')&&!document.querySelector('dialog[open]'))open(false)});
}
