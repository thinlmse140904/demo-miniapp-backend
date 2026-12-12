import http from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const staffKey = process.env.STAFF_KEY || '';
if (staffKey.length < 20) throw Error('Set STAFF_KEY to at least 20 characters.');
const port = Number(process.env.PORT || 3001);
const dbFile = process.env.DB_PATH || 'data/queue.sqlite';
mkdirSync(path.dirname(dbFile), {recursive:true});
const db = new DatabaseSync(dbFile);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000;
CREATE TABLE IF NOT EXISTS tickets (
  id TEXT PRIMARY KEY, owner TEXT NOT NULL, booth TEXT NOT NULL, seq INTEGER NOT NULL,
  status TEXT NOT NULL, UNIQUE(booth,seq));
CREATE UNIQUE INDEX IF NOT EXISTS one_active ON tickets(owner,booth) WHERE status IN ('waiting','called');
CREATE UNIQUE INDEX IF NOT EXISTS one_called ON tickets(booth) WHERE status='called';
CREATE TABLE IF NOT EXISTS requests (actor TEXT, key TEXT, route TEXT, result TEXT, PRIMARY KEY(actor,key));`);
const booths = {NF:'Fade & Neon zone',TT:'Tết zone'};
const hash = value => createHash('sha256').update(value).digest();
function fail(status,code){throw Object.assign(Error(code),{status,code});}
const all=(sql,...args)=>db.prepare(sql).all(...args);
const one=(sql,...args)=>db.prepare(sql).get(...args);
const run=(sql,...args)=>db.prepare(sql).run(...args);
function publicTicket(row){
  const ahead=row.status==='waiting'?one("SELECT count(*) n FROM tickets WHERE booth=? AND seq<? AND status IN ('waiting','called')",row.booth,row.seq).n:0;
  return {id:row.id,booth:row.booth,number:row.booth+'-'+String(row.seq).padStart(3,'0'),status:row.status,ahead};
}
function change(actor,key,route,fn){
  if(!/^[a-zA-Z0-9-]{16,80}$/.test(key))fail(400,'INVALID_OPERATION_KEY');
  db.exec('BEGIN IMMEDIATE');
  try {
    const old=one('SELECT route,result FROM requests WHERE actor=? AND key=?',actor,key);
    if(old && old.route!==route)fail(409,'KEY_REUSED');
    const result=old?JSON.parse(old.result):fn();
    if(!old)run('INSERT INTO requests VALUES(?,?,?,?)',actor,key,route,JSON.stringify(result));
    db.exec('COMMIT');
    return result;
  }catch(error){db.exec('ROLLBACK');throw error;}
}
function handle(req,res){
  const route=new URL(req.url,'http://localhost').pathname;
  const reply=(status,body,extra={})=>{res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store',...extra});res.end(JSON.stringify(body));};
  res.setHeader('Access-Control-Allow-Origin','*');
  res.setHeader('Access-Control-Allow-Headers','Authorization, Idempotency-Key, Content-Type');
  res.setHeader('Access-Control-Allow-Methods','GET, POST, OPTIONS');
  try{
    if(req.method==='OPTIONS'){res.writeHead(204);return res.end();}
    if(req.method==='GET' && route==='/health')return reply(200,{ok:one('SELECT 1 ok').ok===1,version:'0.1.0'});
    if(req.method==='GET' && route==='/api/v1/booths')return reply(200,Object.entries(booths).map(([id,name])=>({id,name,waiting:one("SELECT count(*) n FROM tickets WHERE booth=? AND status='waiting'",id).n})));
    const bearer=(req.headers.authorization||'').replace(/^Bearer /,'');
    const staff=route.includes('/staff/');
    if(staff && !timingSafeEqual(hash(bearer),hash(staffKey)))fail(401,'STAFF_KEY_REQUIRED');
    if(!staff && !/^[a-f0-9]{64}$/.test(bearer))fail(401,'VISITOR_TOKEN_REQUIRED');
    const actor=staff?'staff':hash(bearer).toString('hex');
    if(req.method==='GET' && route==='/api/v1/me/tickets')return reply(200,all('SELECT * FROM tickets WHERE owner=? ORDER BY rowid DESC LIMIT 20',actor).map(publicTicket));
    if(req.method==='GET' && route==='/api/v1/staff/tickets')return reply(200,all("SELECT * FROM tickets WHERE status IN ('waiting','called') ORDER BY booth,seq").map(publicTicket));
    if(req.method!=='POST')fail(404,'NOT_FOUND');
    const result=change(actor,req.headers['idempotency-key']||'',route,()=>{
      let match=route.match(/^\/api\/v1\/booths\/(NF|TT)\/tickets$/);
      if(match){
        const booth=match[1];
        if(one("SELECT id FROM tickets WHERE owner=? AND booth=? AND status IN ('waiting','called')",actor,booth))fail(409,'ACTIVE_TICKET');
        const seq=one('SELECT COALESCE(MAX(seq),0)+1 n FROM tickets WHERE booth=?',booth).n;
        const id=randomUUID();run('INSERT INTO tickets VALUES(?,?,?,?,?)',id,actor,booth,seq,'waiting');
        return publicTicket(one('SELECT * FROM tickets WHERE id=?',id));
      }
      match=route.match(/^\/api\/v1\/staff\/booths\/(NF|TT)\/calls$/);
      if(match){
        const booth=match[1];
        if(one("SELECT id FROM tickets WHERE booth=? AND status='called'",booth))fail(409,'FINISH_CURRENT');
        const ticket=one("SELECT id FROM tickets WHERE booth=? AND status='waiting' ORDER BY seq LIMIT 1",booth);
        if(!ticket)fail(409,'EMPTY_QUEUE');
        run("UPDATE tickets SET status='called' WHERE id=?",ticket.id);
        return publicTicket(one('SELECT * FROM tickets WHERE id=?',ticket.id));
      }
      match=route.match(/^\/api\/v1\/staff\/tickets\/([a-f0-9-]+)\/completions$/);
      if(match){
        if(!run("UPDATE tickets SET status='done' WHERE id=? AND status='called'",match[1]).changes)fail(409,'NOT_CALLED');
        return publicTicket(one('SELECT * FROM tickets WHERE id=?',match[1]));
      }
      fail(404,'NOT_FOUND');
    });
    reply(201,result);
  }catch(error){const busy=error.errcode===5;reply(error.status||(busy?503:500),{code:error.status?error.code:busy?'BUSY':'SERVER_ERROR'},busy?{'Retry-After':'2'}:{});}
}
const server=http.createServer(handle);
server.headersTimeout=10000;server.requestTimeout=15000;
server.listen(port,'0.0.0.0',()=>console.log('Queue API listening on '+port));
