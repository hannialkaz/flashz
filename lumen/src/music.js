/* Music drawer: paste a Spotify or YouTube Music link and it plays in a panel at the side.
   The drawer lives outside #app, so the player keeps going while the screens change.
   The player is only loaded once the drawer is first opened, so Spotify and YouTube
   are not contacted for people who never use it. */
const KEY='lumen.music';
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

export function initMusic({toast}={}){
  const st=Object.assign({url:'',recent:[]},load());
  const btn=document.createElement('button');
  btn.type='button';btn.className='btn ghost mu-btn';btn.id='nav-music';
  btn.setAttribute('aria-label','Music');btn.setAttribute('aria-expanded','false');btn.setAttribute('aria-controls','music');
  btn.title='Music';btn.innerHTML=NOTE;
  document.querySelector('.top nav').append(btn);

  const box=document.createElement('aside');
  box.id='music';box.className='mu';box.setAttribute('aria-label','Music');box.inert=true;
  box.innerHTML=`<div class="mu-h"><h2>Music</h2><button type="button" class="mu-x" aria-label="Close music">×</button></div>
<form class="mu-f"><label class="sr" for="mu-in">Spotify or YouTube Music link</label>
<input id="mu-in" type="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="Paste a Spotify or YouTube Music link">
<button class="btn pri" type="submit">Play</button></form>
<div class="mu-p" id="mu-p"></div>
<div class="mu-r" id="mu-r"></div>
<p class="mu-n">Spotify plays full songs if you're signed in to Spotify in this browser, otherwise 30-second previews. YouTube Music links play through YouTube.</p>`;
  document.body.append(box);
  const inp=box.querySelector('#mu-in'),player=box.querySelector('#mu-p'),rec=box.querySelector('#mu-r');
  let started=false;

  function show(url){
    const e=parseMusic(url);
    if(!e){player.innerHTML='<div class="mu-empty">Paste a playlist, album or song link from Spotify or YouTube Music.</div>';player.className='mu-p';btn.classList.remove('on');return}
    player.className='mu-p'+(e.tall?' tall':'')+' '+e.kind;
    player.innerHTML='';
    const f=document.createElement('iframe');
    f.src=e.src;f.title=e.label+' player';f.loading='lazy';
    f.allow='autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture';
    f.referrerPolicy='strict-origin-when-cross-origin';
    player.append(f);btn.classList.add('on');
  }
  function recent(){
    rec.innerHTML='';
    const others=st.recent.filter(r=>r!==st.url);
    if(!others.length)return;
    const h=document.createElement('span');h.className='mu-rh';h.textContent='Recent';rec.append(h);
    others.forEach(r=>{const e=parseMusic(r);if(!e)return;
      const b=document.createElement('button');b.type='button';b.className='mu-ri';
      b.innerHTML=`<i class="${e.kind}"></i><span></span>`;b.querySelector('span').textContent=r.replace(/^https?:\/\/(www\.)?/,'');
      b.title=r;b.onclick=()=>use(r);rec.append(b)});
  }
  function use(url){
    st.url=url;st.recent=[url,...st.recent.filter(r=>r!==url)].slice(0,5);save(st);
    inp.value='';show(url);recent();
  }
  function open(on){
    box.classList.toggle('open',on);box.inert=!on;btn.setAttribute('aria-expanded',String(on));
    document.body.classList.toggle('mu-open',on);
    if(on){if(!started){started=true;show(st.url);recent()}if(!st.url)setTimeout(()=>inp.focus(),200)}
    else if(box.contains(document.activeElement))btn.focus();
  }
  box.querySelector('form').onsubmit=ev=>{ev.preventDefault();
    const v=inp.value.trim();if(!v)return;
    if(!parseMusic(v)){toast&&toast("That isn't a Spotify or YouTube Music link");return}
    use(v)};
  btn.onclick=()=>open(!box.classList.contains('open'));
  box.querySelector('.mu-x').onclick=()=>open(false);
  addEventListener('keydown',ev=>{if(ev.key==='Escape'&&box.classList.contains('open')&&!document.querySelector('dialog[open]'))open(false)});
}
