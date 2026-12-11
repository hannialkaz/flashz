/* ---------- importer: turns a dropped file or pasted text into cards ----------
   Every reader returns {cards:[{front,back,deck?,sched?}], decks:[names], media, source}.
   Libraries are passed in as loaders (libs.fflate, libs.zstd, libs.sql) so they only download when needed. */

const IMP_DAY=864e5;
const BULLET=/^\s*(?:[-*•‣◦▪]|\d+[.)])\s+/;

/* plain text: one card per line, or Q:/A: blocks */
export function parseText(s){
  s=String(s||'').replace(/^\uFEFF/,'');
  const lines=s.split(/\r?\n/);
  if(/^\s*Q\s*[:.)]/im.test(s)&&/^\s*A\s*[:.)]/im.test(s)){
    const out=[];let cur=null,part=null;
    for(const l of lines){
      const q=l.match(/^\s*Q\s*[:.)]\s*(.*)$/i),a=l.match(/^\s*A\s*[:.)]\s*(.*)$/i);
      if(q){if(cur&&cur.front&&cur.back)out.push(cur);cur={front:q[1],back:''};part='front'}
      else if(a&&cur){cur.back=a[1];part='back'}
      else if(cur&&part&&l.trim())cur[part]+=(cur[part]?'\n':'')+l.trim();
    }
    if(cur&&cur.front&&cur.back)out.push(cur);
    return out.map(c=>({front:c.front.trim(),back:c.back.trim()})).filter(c=>c.front&&c.back);
  }
  const out=[];
  for(const raw of lines){
    if(!raw.trim()||raw.trim().startsWith('#'))continue;
    let f,b;
    if(raw.includes('\t')){const m=raw.split('\t');f=m[0];b=m.slice(1).filter(x=>x.trim()).join(' ')}
    else{
      const l=raw.trim().replace(BULLET,''),dash=l.match(/\s[-–—]\s/);
      if(l.includes('::')){const m=l.split('::');f=m[0];b=m.slice(1).join(' ')}
      else if(dash){f=l.slice(0,dash.index);b=l.slice(dash.index+dash[0].length)}
      else if(l.includes(';')){const m=l.split(';');f=m[0];b=m.slice(1).join(' ')}
      else{const m=l.match(/^([^:]{1,80}):\s+(.+)$/);if(m){f=m[1];b=m[2]}}
    }
    f=(f||'').trim();b=(b||'').trim();
    if(f&&b)out.push({front:f,back:b});
  }
  return out;
}

/* spreadsheets: rows of cells, first two filled columns become front and back */
export function parseCSV(s,delim){
  s=String(s||'').replace(/^\uFEFF/,'');
  if(!delim){const first=s.split(/\r?\n/,1)[0]||'';delim=first.includes('\t')?'\t':(first.split(';').length>first.split(',').length?';':',')}
  const rows=[];let row=[],cell='',q=false;
  for(let i=0;i<s.length;i++){
    const ch=s[i];
    if(q){if(ch==='"'){if(s[i+1]==='"'){cell+='"';i++}else q=false}else cell+=ch}
    else if(ch==='"'&&cell==='')q=true;
    else if(ch===delim){row.push(cell);cell=''}
    else if(ch==='\n'||ch==='\r'){if(ch==='\r'&&s[i+1]==='\n')i++;row.push(cell);rows.push(row);row=[];cell=''}
    else cell+=ch;
  }
  if(cell||row.length){row.push(cell);rows.push(row)}
  return rowsToCards(rows);
}
function rowsToCards(rows){
  const HEAD=/^(front|back|term|terms|definition|definitions|question|questions|answer|answers|word|words|meaning|meanings|side ?[12ab]|english|translation)$/i;
  rows=rows.map(r=>r.map(c=>String(c??'').trim()).filter(Boolean)).filter(r=>r.length>=2);
  if(rows[0]&&HEAD.test(rows[0][0])&&HEAD.test(rows[0][1]))rows.shift();
  return rows.map(r=>({front:r[0],back:r[1]}));
}

/* Excel .xlsx: a zip of XML; read the first sheet */
async function readXlsx(buf,libs){
  const {unzipSync,strFromU8}=await libs.fflate();
  const z=unzipSync(new Uint8Array(buf),{filter:f=>/^xl\/(sharedStrings\.xml|workbook\.xml|_rels\/workbook\.xml\.rels|worksheets\/[^/]+\.xml)$/.test(f.name)});
  const xml=n=>z[n]?new DOMParser().parseFromString(strFromU8(z[n]),'application/xml'):null;
  const ss=[...(xml('xl/sharedStrings.xml')?.getElementsByTagName('si')||[])].map(si=>[...si.getElementsByTagName('t')].map(t=>t.textContent).join(''));
  let path='xl/worksheets/sheet1.xml';
  try{const wb=xml('xl/workbook.xml'),rel=xml('xl/_rels/workbook.xml.rels');const id=wb.getElementsByTagName('sheet')[0].getAttribute('r:id');
    const t=[...rel.getElementsByTagName('Relationship')].find(r=>r.getAttribute('Id')===id).getAttribute('Target');path='xl/'+t.replace(/^\/?xl\//,'').replace(/^\//,'')}catch(e){}
  if(!z[path])path=Object.keys(z).find(k=>k.startsWith('xl/worksheets/'));
  const sh=xml(path);if(!sh)throw new Error('That spreadsheet has no sheets to read.');
  const col=r=>{let n=0;for(const ch of r.replace(/\d+/g,''))n=n*26+ch.charCodeAt(0)-64;return n-1};
  const rows=[...sh.getElementsByTagName('row')].map(r=>{const out=[];
    for(const c of r.getElementsByTagName('c')){const t=c.getAttribute('t'),v=c.getElementsByTagName('v')[0]?.textContent??'';
      out[col(c.getAttribute('r')||'A')]=t==='s'?ss[+v]??'':t==='inlineStr'?[...c.getElementsByTagName('t')].map(x=>x.textContent).join(''):v}
    return Array.from(out,x=>x??'')});
  return rowsToCards(rows);
}

/* Anki field HTML to Flashz text (**bold**, *italic*, `code`, line breaks) */
function htmlToText(h,st){
  h=String(h||'').replace(/\[sound:[^\]]*\]/g,()=>{st.media++;return ''});
  const doc=new DOMParser().parseFromString('<body>'+h,'text/html');
  const walk=n=>{let o='';
    for(const c of n.childNodes){
      if(c.nodeType===3)o+=c.nodeValue.replace(/\s+/g,' ');
      else if(c.nodeType===1){const t=c.tagName;
        if(t==='BR')o+='\n';
        else if(t==='IMG'||t==='AUDIO'||t==='VIDEO')st.media++;
        else if(t!=='SCRIPT'&&t!=='STYLE'){let s=walk(c);const w=s.trim();
          if(w&&(t==='B'||t==='STRONG'))s='**'+w+'**';else if(w&&(t==='I'||t==='EM'))s='*'+w+'*';else if(w&&t==='CODE')s='`'+w+'`';
          if(/^(DIV|P|LI|TR|H[1-6]|UL|OL|TABLE|BLOCKQUOTE)$/.test(t))s='\n'+s+'\n';o+=s}}}
    return o};
  return walk(doc.body).replace(/[ \t]+\n/g,'\n').replace(/\n[ \t]+/g,'\n').replace(/\n{3,}/g,'\n\n').trim();
}

/* Anki .apkg / .colpkg: a zip holding an SQLite database */
async function readApkg(buf,libs){
  let media=0;
  const {unzipSync}=await libs.fflate();
  const z=unzipSync(new Uint8Array(buf),{filter:f=>{if(/^\d+$/.test(f.name))media++;return /^collection\.anki2(1b?)?$/.test(f.name)}});
  let db=z['collection.anki21b'];
  if(db){const {decompress}=await libs.zstd();db=decompress(db)}
  else db=z['collection.anki21']||z['collection.anki2'];
  if(!db)throw new Error('That file doesn’t look like an Anki deck.');
  const SQL=await libs.sql(),d=new SQL.Database(db);
  try{
    const q=s=>{const r=d.exec(s)[0];return r?r.values:[]};
    const [[crt,colDecks]]=q('select crt,decks from col');
    const dn={};
    try{for(const [id,name] of q('select id,name from decks'))dn[id]=String(name).split('\x1f').join('::')}
    catch(e){try{for(const [id,v] of Object.entries(JSON.parse(colDecks||'{}')))dn[id]=v.name}catch(e2){}}
    const first={};
    for(const c of q('select nid,did,ord,type,queue,due,ivl,factor,reps,lapses from cards order by nid,ord'))if(!(c[0] in first))first[c[0]]=c;
    const st={media:0},cards=[],used=new Set();
    const start=new Date((crt||0)*1000);start.setHours(0,0,0,0);
    for(const [nid,flds] of q('select id,flds from notes order by id')){
      const f=String(flds).split('\x1f');let front,back;
      if(/\{\{c\d+::/.test(f[0])){
        front=htmlToText(f[0].replace(/\{\{c\d+::(.*?)(?:::(.*?))?\}\}/g,(_,a,hint)=>'['+(hint||'…')+']'),st);
        back=htmlToText(f[0].replace(/\{\{c\d+::(.*?)(?:::.*?)?\}\}/g,'<b>$1</b>'),st);
        const extra=f.slice(1).map(x=>htmlToText(x,st)).filter(Boolean).join('\n');if(extra)back+='\n\n'+extra;
      }else{
        front=htmlToText(f[0],st);back=f.slice(1).map(x=>htmlToText(x,st)).find(Boolean)||'';
      }
      if(!front||!back)continue;
      const c=first[nid],deck=c?dn[c[1]]||'Imported from Anki':'Imported from Anki';used.add(deck);
      const card={front,back,deck};
      if(c&&c[3]===2&&c[6]>0){card.sched={state:'review',ivl:c[6],ease:c[7]?c[7]/1000:2.5,reps:c[8]||0,lapses:c[9]||0,step:0,due:+start+c[5]*IMP_DAY}}
      cards.push(card);
    }
    return {cards,decks:[...used],media:Math.max(media,st.media),source:'apkg'};
  }finally{d.close()}
}

export async function readFile(file,libs){
  const ext=(file.name.split('.').pop()||'').toLowerCase();
  let r;
  if(ext==='apkg'||ext==='colpkg')return readApkg(await file.arrayBuffer(),libs);
  if(ext==='xlsx')r=await readXlsx(await file.arrayBuffer(),libs);
  else if(['docx','doc','pdf','pages','odt','rtf','xls','numbers'].includes(ext))
    throw new Error(ext==='xls'||ext==='numbers'?'Save the spreadsheet as .xlsx or .csv, then try again.':'To make cards from a Word or PDF file, use the “Notes, with AI” tab.');
  else if(ext==='csv'||ext==='tsv')r=parseCSV(await file.text(),ext==='tsv'?'\t':null);
  else r=parseText(await file.text());
  if(!r.length)throw new Error('No cards found in that file. Put one card per line, with the front and back separated by a tab, “ - ”, “::” or “;”.');
  return {cards:r,decks:[],media:0,source:ext};
}

/* Notes for AI cards: plain text out of .txt, .md, .docx or .pdf. */
const decodeXml=s=>s.replace(/&(lt|gt|amp|quot|apos|#\d+|#x[0-9a-f]+);/gi,(m,e)=>({lt:'<',gt:'>',amp:'&',quot:'"',apos:"'"}[e.toLowerCase()]??String.fromCodePoint(e[1].toLowerCase()==='x'?parseInt(e.slice(2),16):+e.slice(1))));
async function readDocx(buf,libs){
  const {unzipSync,strFromU8}=await libs.fflate();
  let z;try{z=unzipSync(new Uint8Array(buf),{filter:f=>f.name==='word/document.xml'})}catch(e){throw new Error('That Word file couldn’t be opened. It may be damaged, or protected with a password.')}
  if(!z['word/document.xml'])throw new Error('That doesn’t look like a Word document.');
  let x=strFromU8(z['word/document.xml']);
  x=x.replace(/<mc:Fallback>[\s\S]*?<\/mc:Fallback>/g,'').replace(/<w:delText[\s\S]*?<\/w:delText>/g,'');
  const paras=x.split(/<\/w:p>/).map(p=>{let out='';
    p.replace(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:(tab|br|cr)\b[^>]*\/?>/g,(m,t,k)=>{out+=t!=null?decodeXml(t):k==='tab'?'\t':'\n';return m});
    return out.trim()});
  return paras.filter(Boolean).join('\n\n');
}
async function readPdf(buf,libs){
  const pdf=await libs.pdf();
  const task=pdf.getDocument({data:new Uint8Array(buf),isEvalSupported:false});let doc;
  try{doc=await task.promise}
  catch(e){throw new Error(e&&e.name==='PasswordException'?'That PDF is protected with a password. Remove the password and try again.':'That PDF couldn’t be opened. It may be damaged.')}
  try{
    const pages=[];
    for(let i=1;i<=doc.numPages;i++){
      const pg=await doc.getPage(i),tc=await pg.getTextContent();
      let s='';for(const it of tc.items){if('str' in it){s+=it.str;if(it.hasEOL)s+='\n'}}
      pages.push(s.replace(/[ \t]+\n/g,'\n').replace(/\n{3,}/g,'\n\n').trim());pg.cleanup();
    }
    const text=pages.filter(Boolean).join('\n\n');
    if((text.match(/\S+/g)||[]).length<Math.max(5,doc.numPages*3))
      throw new Error('No text found in that PDF. It looks like scanned pages or photos, which can’t be read yet. Use a PDF saved from a document, or type the notes in.');
    return text;
  }finally{task.destroy()}
}
export async function readNotesFile(file,libs){
  const ext=(file.name.split('.').pop()||'').toLowerCase();
  if(ext==='docx')return readDocx(await file.arrayBuffer(),libs);
  if(ext==='pdf'||file.type==='application/pdf')return readPdf(await file.arrayBuffer(),libs);
  if(ext==='doc')throw new Error('Old Word files (.doc) can’t be read. Open it in Word, save it as .docx, then try again.');
  if(['pages','odt','rtf','ppt','pptx','key'].includes(ext))throw new Error('That kind of file can’t be read yet. Save it as a PDF or Word (.docx) file, or copy and paste the text.');
  if(!['txt','md','markdown','text'].includes(ext)&&file.type&&!file.type.startsWith('text/'))throw new Error('Open a PDF, Word (.docx) or text file.');
  return (await file.text()).replace(/^﻿/,'');
}
