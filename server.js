"use strict";
// Trilha do Dragão - servidor Node.js (HTTP + API + WebSocket na mesma porta)
const http = require("http");
const fs = require("fs");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "lukinha_";
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, "data.json");
const PUBLIC_FILES = new Set(["/index.html","/app.js","/style.css","/admin-ui.css","/websim-shim.js","/chinese-dragon.png"]);
const MIME = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".png": "image/png"
};

// ---------- "banco de dados" simples em arquivo JSON ----------
let store = { player_stats: {}, project_admins: {}, game_settings: null };
try { store = Object.assign(store, JSON.parse(fs.readFileSync(DATA_FILE, "utf8"))); } catch (e) {}
let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { fs.writeFile(DATA_FILE, JSON.stringify(store), () => {}); }, 500);
}
const topStats = (a, b) => Object.entries(store.player_stats)
  .map(([user_id, v]) => ({ user_id, username: v.username, points: v.points, wins: v.wins }))
  .sort((x, y) => (y[a] - x[a]) || (y[b] - x[b])).slice(0, 10);

// imita as chamadas env.DB.prepare(sql).bind(...).first()/all()/run() usadas no código original
const DB = {
  prepare(sql) {
    const q = sql.replace(/\s+/g, " ");
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() {
        if (q.includes("FROM game_settings")) return store.game_settings ? { settings: store.game_settings } : null;
        if (q.includes("FROM project_admins WHERE")) return store.project_admins[args[0]] ? { user_id: args[0] } : null;
        return null;
      },
      async all() {
        if (q.includes("FROM project_admins")) return { results: Object.entries(store.project_admins).map(([user_id, username]) => ({ user_id, username })).sort((a, b) => a.username.localeCompare(b.username)).slice(0, 100) };
        if (q.includes("FROM player_stats ORDER BY points")) return { results: topStats("points", "wins") };
        if (q.includes("FROM player_stats ORDER BY wins")) return { results: topStats("wins", "points") };
        return { results: [] };
      },
      async run() {
        const S = store.player_stats; let changes = 0;
        if (q.startsWith("INSERT INTO game_settings")) { store.game_settings = args[0]; changes = 1; }
        else if (q.startsWith("INSERT INTO project_admins")) { store.project_admins[args[0]] = args[1]; changes = 1; }
        else if (q.startsWith("DELETE FROM project_admins")) { if (store.project_admins[args[0]]) { delete store.project_admins[args[0]]; changes = 1; } }
        else if (q.startsWith("DELETE FROM player_stats")) { store.player_stats = {}; changes = 1; }
        else if (q.startsWith("UPDATE player_stats")) { const [amount, username, id] = args; if (S[id]) { S[id].points = Math.max(0, S[id].points - amount); S[id].username = username; changes = 1; } }
        else if (q.startsWith("INSERT INTO player_stats")) {
          const [id, username, third] = args; const cur = S[id] || { username, points: 0, wins: 0 };
          if (q.includes("VALUES (?, ?, 100, 1)")) { cur.points += 100; cur.wins += 1; }
          else if (q.includes("wins=excluded.wins")) { cur.wins = args[2]; }
          else if (q.includes("points=points+excluded.points")) { cur.points += third; }
          cur.username = username; S[id] = cur; changes = 1;
        }
        save();
        return { meta: { changes } };
      }
    };
    return stmt;
  }
};
const env = { DB };

const roomApi = {
  publish(channel, data) { const set = channels.get(channel); if (!set) return; const msg = JSON.stringify(data); for (const c of set) c._raw(msg); },
  broadcast(data) { const msg = JSON.stringify(data); for (const c of conns.values()) c._raw(msg); },
  censor(text) { return String(text).replace(/[<>]/g, ""); }
};
const room = roomApi;
const conns = new Map();
const channels = new Map();

// ---------- lógica do jogo (a mesma do Websim) ----------
const rooms = new Map();
const sockets = new Map();
const cards = [
  {title:"Prêmio surpresa",category:"BOA SORTE",text:"Você recebeu um prêmio!",delta:5,result:"Avance 5 casas."},
  {title:"Ponte quebrada",category:"ATENÇÃO",text:"A ponte cedeu bem no meio do caminho.",delta:-3,result:"Volte 3 casas."},
  {title:"Atalho secreto",category:"DESCOBERTA",text:"Você encontrou uma passagem escondida.",delta:3,result:"Avance 3 casas."},
  {title:"Trilha de lama",category:"DESAFIO",text:"A lama deixou seus passos bem lentos.",delta:-2,result:"Volte 2 casas."},
  {title:"Baú do caminho",category:"RECOMPENSA",text:"Um baú cheio de energia apareceu na trilha.",delta:4,result:"Avance 4 casas."},
  {title:"Barco à deriva",category:"IMPREVISTO",text:"A correnteza levou seu barco para trás.",delta:-4,result:"Volte 4 casas."},
  {title:"Escada escondida",category:"BOA SORTE",text:"Uma escada firme encurta sua jornada.",delta:6,result:"Avance 6 casas."},
  {title:"Vento contrário",category:"DESAFIO",text:"Uma rajada forte atrapalhou seu avanço.",delta:-5,result:"Volte 5 casas."},
  {title:"Mapa do explorador",category:"DESCOBERTA",text:"O mapa mostrou o caminho mais rápido.",delta:2,result:"Avance 2 casas."},
  {title:"Pedras soltas",category:"ATENÇÃO",text:"Você precisou voltar para atravessar com cuidado.",delta:-1,result:"Volte 1 casa."}
];
const tokenStyles = [
  {color:"#e76f51",shape:"circle"},{color:"#3973c6",shape:"diamond"},{color:"#63a348",shape:"triangle"},
  {color:"#a65db8",shape:"square"},{color:"#e2a52f",shape:"star"},{color:"#2da8a0",shape:"hexagon"}
];
const ladders={4:12,9:18,20:29,33:42,37:45};
const snakes={17:7,27:14,35:24,44:30,48:39};
const DEFAULT_GAME_SETTINGS={goal:70,diceMax:6,turnDelay:2,questions:[8,16,23,31,39,46,52,56,60,64,67,69],ladders:[[4,12],[9,18],[20,29],[33,42],[37,45]],dragons:[[17,7],[27,14],[35,24],[44,30],[48,39]]};
function cleanGameSettings(input={}){const goal=Math.max(20,Math.min(100,Math.round(Number(input.goal)||70))),diceMax=Math.max(2,Math.min(12,Math.round(Number(input.diceMax)||6))),turnDelay=Math.max(0,Math.min(10,Math.round(Number(input.turnDelay)||0)));const pairs=(raw,ascending)=>{if(!Array.isArray(raw))return [];return raw.slice(0,20).map(pair=>[Math.round(Number(pair?.[0])),Math.round(Number(pair?.[1]))]).filter(([a,b])=>Number.isInteger(a)&&Number.isInteger(b)&&a>0&&a<goal&&b>0&&b<goal&&a!==b&&(ascending?b>a:b<a));};const questions=Array.isArray(input.questions)?[...new Set(input.questions.map(Number).filter(n=>Number.isInteger(n)&&n>0&&n<goal))].slice(0,30):DEFAULT_GAME_SETTINGS.questions.filter(n=>n<goal);return {goal,diceMax,turnDelay,questions,ladders:pairs(input.ladders??DEFAULT_GAME_SETTINGS.ladders,true),dragons:pairs(input.dragons??DEFAULT_GAME_SETTINGS.dragons,false)};}
async function readGameSettings(env){try{const row=await env.DB.prepare("SELECT settings FROM game_settings WHERE id=1").first();return cleanGameSettings(row?JSON.parse(row.settings):DEFAULT_GAME_SETTINGS)}catch{return cleanGameSettings(DEFAULT_GAME_SETTINGS)}}
function pairMap(pairs){return Object.fromEntries(pairs||[])}
const uidKey=(conn,token)=>conn.userId||(token?"guest:"+String(token).slice(0,80):conn.id);
const codeGen=()=>Math.random().toString(36).slice(2,6).toUpperCase();
function shuffle(items){const a=[...items];for(let i=a.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[a[i],a[j]]=[a[j],a[i]];}return a;}
function publicRooms(){return [...rooms.values()].filter(r=>r.public&&!r.started&&r.players.length<6).map(r=>({code:r.code,name:r.name,count:r.players.length,max:6}));}
function stateOf(r){return {type:"state",room:{serverNow:Date.now(),code:r.code,name:r.name,public:r.public,settings:r.settings||cleanGameSettings(),started:r.started,players:r.players.map(p=>({key:p.key,name:p.name,bot:p.bot,online:p.online,pos:p.pos,token:p.token})),turn:r.turn,turnDeadline:r.turnDeadline||0,scoreEligible:r.players.filter(p=>p.human).length>=2,winnerPointsMessage:r.winnerPointsMessage||"",lastRoll:r.lastRoll,pending:r.pending?{playerKey:r.players[r.turn]?.key,title:r.pending.title,category:r.pending.category,number:r.pending.number,text:r.pending.text,result:r.pending.result}:null,winner:r.winner,log:r.log.slice(-3),lastMove:r.lastMove}};}
function push(r,room){r.lastActive=Date.now();room.publish("game:"+r.code,stateOf(r));room.broadcast({type:"rooms",rooms:publicRooms()});}
function displayName(value,fallback="Jogador"){const cleaned=room.censor(String(value||"").trim()).replace(/[<>]/g,"").slice(0,24);return cleaned||fallback;}
function addPlayer(r,conn,asBot=false,name,visitorToken){const style=tokenStyles[r.players.length%tokenStyles.length];const p={key:Math.random().toString(36).slice(2,9),uid:asBot?null:uidKey(conn,visitorToken),userId:asBot||conn.identity!=="user"?null:conn.userId,username:asBot?null:conn.username||null,human:!asBot,name:asBot?(name||"Bot médio"):displayName(name,conn.username||"Jogador"),connId:asBot?null:conn.id,bot:asBot,online:true,pos:0,token:{...style}};r.players.push(p);if(conn){if(!asBot)sockets.set(conn.id,{code:r.code,key:p.key});conn.subscribe("game:"+r.code);}return p;}
function say(r,text){r.log.push(text);if(r.log.length>8)r.log.shift();}
function nextTurn(r){if(r.winner)return;r.turn=(r.turn+1)%r.players.length;r.pending=null;r.botHandled=false;r.botDueAt=0;r.turnDeadline=Date.now()+(r.settings?.turnDelay??2)*1000;}
function drawCard(r){if(r.cardIndex>=r.cardDeck.length){r.cardDeck=shuffle(cards.map((_,i)=>i));r.cardIndex=0;}const card=cards[r.cardDeck[r.cardIndex++]];return {...card,number:r.cardIndex};}
function setMovement(r,p,path,from){r.moveSerial++;r.lastMove={id:r.moveSerial,key:p.key,path,from,token:p.token};}
function applyBoardEffect(r,p,path){const ladders=pairMap(r.settings?.ladders),dragons=pairMap(r.settings?.dragons);if(ladders[p.pos]){const dest=ladders[p.pos];say(r,p.name+" subiu a escada até "+dest+"!");p.pos=dest;path.push(dest);}else if(dragons[p.pos]){const dest=dragons[p.pos];say(r,p.name+" escorregou até "+dest+".");p.pos=dest;path.push(dest);}}
function finishTurnOrDraw(r,p){if(p.pos>=r.settings.goal){p.pos=r.settings.goal;r.winner=p.key;say(r,p.name+" chegou ao fim!");return;}applyBoardEffect(r,p,[]);if((r.settings.questions||[]).includes(p.pos)){const card=drawCard(r);r.pending={...card};say(r,p.name+" pegou a carta: "+card.title+".");return;}nextTurn(r);}
async function recordWin(r,p,env){if(r.winnerRecorded)return;r.winnerRecorded=true;if(r.players.filter(x=>x.human).length<2){r.winnerPointsMessage="Partida solo: sem pontos no ranking.";return;}if(p.bot)return;p.userId="name:"+String(p.name||"").toLowerCase().slice(0,40);p.username=p.name;r.winnerPointsMessage="+100 pontos e 1 vitória no ranking!";try{await env.DB.prepare("INSERT INTO player_stats (user_id, username, points, wins) VALUES (?, ?, 100, 1) ON CONFLICT(user_id) DO UPDATE SET points = points + 100, wins = wins + 1, username = excluded.username").bind(p.userId,p.username||p.name).run();}catch(error){console.error("Não foi possível registrar a vitória no ranking:",error);r.winnerPointsMessage="Vitória registrada na partida.";}}
async function roll(r,p,room,env){if(!r.started||r.winner||r.pending||r.players[r.turn]?.key!==p.key||Date.now()<(r.turnDeadline||0))return false;r.turnDeadline=0;const from=p.pos;const n=1+Math.floor(Math.random()*(r.settings?.diceMax||6));r.lastRoll=n;const path=[];if(n===1){const card=drawCard(r);r.pending={...card};r.botDueAt=p.bot?Date.now()+2000:0;say(r,p.name+" rolou a interrogação e pegou a carta: "+card.title+".");}else{for(let i=0;i<n;i++){if(p.pos<(r.settings?.goal||70))p.pos++;path.push(p.pos);}if(p.pos>=(r.settings?.goal||70)){p.pos=r.settings?.goal||70;r.winner=p.key;say(r,p.name+" chegou ao fim!");await recordWin(r,p,env);}else{applyBoardEffect(r,p,path);if((r.settings.questions||[]).includes(p.pos)){const card=drawCard(r);r.pending={...card};r.botDueAt=p.bot?Date.now()+2000:0;say(r,p.name+" pegou a carta: "+card.title+".");}else nextTurn(r);}}setMovement(r,p,path,from);say(r,p.name+" rolou "+n+".");push(r,room);return true;}
async function resolveCard(r,p,room,env){if(!r.pending||r.players[r.turn]?.key!==p.key)return;const card=r.pending;r.pending=null;const from=p.pos,path=[];const delta=card.delta;if(delta>0){for(let i=0;i<delta&&p.pos<(r.settings?.goal||70);i++){p.pos++;path.push(p.pos);}}else{for(let i=0;i<Math.abs(delta)&&p.pos>0;i++){p.pos--;path.push(p.pos);}}if(p.pos>=(r.settings?.goal||70)){p.pos=r.settings?.goal||70;r.winner=p.key;say(r,p.name+" chegou à casa "+(r.settings?.goal||70)+" e venceu!");await recordWin(r,p,env);}else{applyBoardEffect(r,p,path);say(r,p.name+" aplicou a carta: "+card.result);if((r.settings.questions||[]).includes(p.pos)){const next=drawCard(r);r.pending={...next};r.botDueAt=p.bot?Date.now()+2000:0;say(r,p.name+" caiu numa nova interrogação e pegou outra carta.");}else nextTurn(r);}if(!path.length)path.push(p.pos);setMovement(r,p,path,from);push(r,room);}
async function getAdminRole(request,env){
 const rawUserId=request.headers.get("x-websim-user-id"),ownerId=request.headers.get("x-websim-project-owner-id");
 const isSignedIn=!!rawUserId&&request.headers.get("x-websim-user-is-anonymous")!=="true";
 if(!isSignedIn)return{userId:null,ownerId,isOwner:false,isAdmin:false};
 const userId=rawUserId;
 // Only the actual project owner manages the explicitly approved ADM list.
 // Project collaborators do not automatically receive game administrator access.
 const isOwner=!!ownerId&&userId===ownerId;
 if(isOwner)return{userId,ownerId,isOwner:true,isAdmin:true};
 // Additional ADM access comes only from an owner-approved persistent DB row.
 const admin=await env.DB.prepare("SELECT user_id FROM project_admins WHERE user_id = ?").bind(userId).first();
 return{userId,ownerId,isOwner:false,isAdmin:!!admin};
}
async function handleApi(request,env){
 const url=new URL(request.url);
 if(request.method==="GET"&&url.pathname==="/api/game-settings"){return Response.json(await readGameSettings(env));}
 if(request.method==="POST"&&url.pathname==="/api/admin/game-settings"){const role=await getAdminRole(request,env);if(!role.isAdmin)return Response.json({error:"Apenas administradores podem personalizar o jogo."},{status:403});let body;try{body=await request.json()}catch{return Response.json({error:"Dados inválidos."},{status:400});}const clean=cleanGameSettings(body),questions=Array.isArray(body.questions)?body.questions.map(Number):clean.questions,ladders=Array.isArray(body.ladders)?body.ladders:clean.ladders,dragons=Array.isArray(body.dragons)?body.dragons:clean.dragons;if(questions.some(n=>!Number.isInteger(n)||n<1||n>=clean.goal)||questions.length>30)return Response.json({error:"Casas de carta inválidas. Use números entre 1 e a chegada."},{status:400});const checked=cleanGameSettings({...clean,questions,ladders,dragons});if(checked.ladders.length!==ladders.length||checked.dragons.length!==dragons.length)return Response.json({error:"Escadas/dragões inválidos. Use origem>destino (ex.: 4>12)."},{status:400});await env.DB.prepare("INSERT INTO game_settings (id,settings) VALUES (1,?) ON CONFLICT(id) DO UPDATE SET settings=excluded.settings").bind(JSON.stringify(checked)).run();return Response.json({ok:true,settings:checked});}
 if(request.method==="GET"&&url.pathname==="/api/admin/status"){
  const role=await getAdminRole(request,env);
  return Response.json({signedIn:!!role.userId,isOwner:role.isOwner,isAdmin:role.isAdmin});
 }
 if(request.method==="GET"&&url.pathname==="/api/admin/users"){
  const role=await getAdminRole(request,env);
  if(!role.isOwner)return Response.json({error:"Somente o dono do projeto pode gerenciar administradores."},{status:403});
  const {results}=await env.DB.prepare("SELECT user_id,username FROM project_admins ORDER BY username LIMIT 100").all();
  return Response.json({admins:results});
 }
 if(request.method==="POST"&&url.pathname==="/api/admin/users"){
  const role=await getAdminRole(request,env);
  if(!role.isOwner)return Response.json({error:"Somente o dono do projeto pode nomear administradores."},{status:403});
  let body;try{body=await request.json()}catch{return Response.json({error:"Dados inválidos."},{status:400});}
  const targetId=String(body.userId||"").trim().slice(0,120),username=String(body.username||"").trim().replace(/^@/,"").slice(0,40);
  if(!targetId||!username)return Response.json({error:"Informe uma conta Websim válida."},{status:400});
  if(targetId===role.ownerId)return Response.json({error:"O dono já tem acesso permanente de administrador."},{status:400});
  await env.DB.prepare("INSERT INTO project_admins (user_id,username) VALUES (?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username").bind(targetId,username).run();
  return Response.json({ok:true});
 }
 const adminDelete=url.pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
 if(request.method==="DELETE"&&adminDelete){
  const role=await getAdminRole(request,env);
  if(!role.isOwner)return Response.json({error:"Somente o dono do projeto pode remover administradores."},{status:403});
  let targetId;try{targetId=decodeURIComponent(adminDelete[1])}catch{return Response.json({error:"Conta inválida."},{status:400});}
  if(!targetId||targetId===role.ownerId)return Response.json({error:"O dono não pode perder o cargo de administrador."},{status:400});
  const result=await env.DB.prepare("DELETE FROM project_admins WHERE user_id = ?").bind(targetId).run();
  if(!result.meta?.changes)return Response.json({error:"Administrador não encontrado."},{status:404});
  return Response.json({ok:true});
 }
 if(request.method==="POST"&&url.pathname==="/api/admin/rankings"){
  const role=await getAdminRole(request,env);
  if(!role.isAdmin)return Response.json({error:"Apenas administradores podem alterar o ranking."},{status:403});
  let body;try{body=await request.json()}catch{return Response.json({error:"Dados inválidos."},{status:400});}
  if(body.action==="reset"){await env.DB.prepare("DELETE FROM player_stats").run();return Response.json({ok:true,reset:true});}
  if(body.action==="set_wins"){const targetId=String(body.userId||"").trim().slice(0,120),username=String(body.username||"").trim().replace(/^@/,"").slice(0,40),wins=Number(body.amount);if(!targetId||!username||!Number.isSafeInteger(wins)||wins<0||wins>1000000)return Response.json({error:"Informe vitórias entre 0 e 1.000.000."},{status:400});await env.DB.prepare("INSERT INTO player_stats (user_id,username,points,wins) VALUES (?,?,0,?) ON CONFLICT(user_id) DO UPDATE SET wins=excluded.wins,username=excluded.username").bind(targetId,username,wins).run();return Response.json({ok:true});}
  const targetId=String(body.userId||"").trim().slice(0,120),username=String(body.username||"").trim().replace(/^@/,"").slice(0,40),amount=Number(body.amount);
  if(!targetId||!username||!Number.isSafeInteger(amount)||amount<1||amount>1000000)return Response.json({error:"Conta ou quantidade inválida (1 a 1.000.000 pontos)."},{status:400});
  if(body.action==="add_points"){
   await env.DB.prepare("INSERT INTO player_stats (user_id,username,points,wins) VALUES (?,?,?,0) ON CONFLICT(user_id) DO UPDATE SET points=points+excluded.points,username=excluded.username").bind(targetId,username,amount).run();
  }else if(body.action==="remove_points"){
   const result=await env.DB.prepare("UPDATE player_stats SET points=MAX(0,points-?),username=? WHERE user_id=?").bind(amount,username,targetId).run();
   if(!result.meta?.changes)return Response.json({error:"Essa pessoa ainda não tem pontos no ranking."},{status:404});
  }else return Response.json({error:"Ação desconhecida."},{status:400});
  return Response.json({ok:true});
 }
 if(request.method==="GET"&&url.pathname==="/api/rankings"){
  const [points,wins]=await Promise.all([
   env.DB.prepare("SELECT user_id, username, points, wins FROM player_stats ORDER BY points DESC, wins DESC LIMIT 10").all(),
   env.DB.prepare("SELECT user_id, username, points, wins FROM player_stats ORDER BY wins DESC, points DESC LIMIT 10").all()
  ]);
  return Response.json({points:points.results,wins:wins.results});
 }
 return new Response("Not found",{status:404});
}
const handlers={tickMs:200,async onConnect(conn,room){sockets.set(conn.id,{code:null,key:null});},async onMessage(conn,message,room,env){let m;try{m=JSON.parse(message);}catch{return;}const guestToken=String(m.guestToken||"").slice(0,80),userKey=uidKey(conn,guestToken);
 if(m.type==="refresh_settings"){
  const settings=await readGameSettings(env),now=Date.now(),seat=sockets.get(conn.id),currentRoom=seat?.code?rooms.get(seat.code):null;
  for(const r of rooms.values()){
   if(!r.started){r.settings=settings;push(r,room);continue;}
   if(r!==currentRoom||r.winner)continue;
   const oldDelay=Number(r.settings?.turnDelay??2),oldDeadline=Number(r.turnDeadline||0);
   r.settings={...r.settings,turnDelay:settings.turnDelay};
   if(!r.pending){const remaining=oldDeadline>0?Math.max(0,oldDeadline-now):0,elapsed=Math.max(0,oldDelay*1000-remaining);r.turnDeadline=now+Math.max(0,settings.turnDelay*1000-elapsed);}
   push(r,room);
  }
  return;
 }
 if(m.type==="list"){conn.send({type:"rooms",rooms:publicRooms()});return;}
 if(m.type==="create"){if([...rooms.values()].some(r=>r.players.some(p=>p.uid===userKey&&p.online))){conn.send({type:"error",message:"Você já está em uma sala. Use Voltar para retomar."});return;}let code;do{code=codeGen();}while(rooms.has(code));const r={code,name:room.censor(String(m.name||"Trilha da turma")).slice(0,28),public:!!m.public,settings:await readGameSettings(env),started:false,players:[],turn:0,turnDeadline:0,lastRoll:null,pending:null,winner:null,winnerRecorded:false,winnerPointsMessage:"",log:[],botHandled:false,botDueAt:0,cardDeck:shuffle(cards.map((_,i)=>i)),cardIndex:0,moveSerial:0,lastMove:null,lastActive:Date.now()};rooms.set(code,r);const player=addPlayer(r,conn,false,m.playerName,guestToken);conn.send({type:"joined",code,key:player.key});push(r,room);return;}
 if(m.type==="join"||m.type==="resume"){const code=String(m.code||"").toUpperCase().slice(0,8),r=rooms.get(code);if(!r){conn.send({type:"error",message:"Essa sala não está mais disponível."});return;}let p=r.players.find(x=>x.uid===userKey);if(p){p.name=displayName(m.playerName,p.name||conn.username||"Jogador");p.connId=conn.id;p.online=true;p.bot=false;sockets.set(conn.id,{code,key:p.key});conn.subscribe("game:"+code);conn.send({type:"joined",code,key:p.key});push(r,room);return;}if(r.started||r.players.length>=6){conn.send({type:"error",message:"A sala já começou ou está cheia."});return;}if([...rooms.values()].some(other=>other.players.some(x=>x.uid===userKey&&x.online))){conn.send({type:"error",message:"Você já está em outra sala."});return;}p=addPlayer(r,conn,false,m.playerName,guestToken);conn.send({type:"joined",code,key:p.key});push(r,room);return;}
 const seat=sockets.get(conn.id),r=seat&&rooms.get(seat.code),p=r&&r.players.find(x=>x.key===seat.key);if(!r||!p)return;
 if(m.type==="start"){if(r.started||r.players.length<1)return;r.settings=await readGameSettings(env);r.started=true;r.turn=0;r.turnDeadline=Date.now()+(r.settings?.turnDelay??2)*1000;say(r,"A partida começou! Primeiro a chegar à casa "+r.settings.goal+" vence.");push(r,room);return;}
 if(m.type==="addbot"){if(r.started||r.players.length>=6)return;addPlayer(r,conn,true);say(r,"Um bot médio entrou na partida.");push(r,room);return;}
 if(m.type==="roll"){await roll(r,p,room,env);return;}
 if(m.type==="resolve_card"){await resolveCard(r,p,room,env);return;}
 if(m.type==="takeover"||m.type==="leave"){p.bot=true;p.online=false;p.connId=null;say(r,p.name+" saiu; o bot assumiu a peça.");conn.unsubscribe("game:"+r.code);sockets.set(conn.id,{code:null,key:null});push(r,room);return;}
 },async onTick(room,env){for(const r of rooms.values()){if(!r.started||r.winner)continue;const p=r.players[r.turn];if(!p)continue;if(r.pending){if(!p.bot)continue;if(!r.botDueAt)r.botDueAt=Date.now()+2000;if(Date.now()<r.botDueAt)continue;r.botDueAt=0;await resolveCard(r,p,room,env);continue;}if(!r.turnDeadline)r.turnDeadline=Date.now()+(r.settings?.turnDelay??2)*1000;if(p.bot&&Date.now()>=r.turnDeadline)await roll(r,p,room,env);}},async onClose(conn,room){const seat=sockets.get(conn.id);sockets.delete(conn.id);if(!seat?.key)return;const r=rooms.get(seat.code);if(!r)return;const p=r.players.find(x=>x.key===seat.key);if(!p)return;p.bot=true;p.online=false;p.connId=null;say(r,p.name+" desconectou; o bot assumiu a peça.");push(r,room);}};

// ---------- rede ----------
const server = http.createServer(async (req, res) => {
  let urlPath = "/";
  try { urlPath = decodeURIComponent((req.url || "/").split("?")[0]); } catch (e) {}
  if (urlPath === "/health") { res.writeHead(200); res.end("ok"); return; }
  if (urlPath.startsWith("/api/")) {
    try {
      const chunks = []; let size = 0;
      for await (const c of req) { size += c.length; if (size > 20000) { res.writeHead(413); res.end(); return; } chunks.push(c); }
      const headers = {};
      for (const k of ["content-type"]) if (req.headers[k]) headers[k] = req.headers[k];
      const pw = String(req.headers["x-admin-password"] || "");
      if (ADMIN_PASSWORD && pw === ADMIN_PASSWORD) {
        headers["x-websim-user-id"] = "admin"; headers["x-websim-project-owner-id"] = "admin"; headers["x-websim-user-is-anonymous"] = "false";
      }
      const hasBody = !["GET", "HEAD"].includes(req.method);
      const request = new Request("http://localhost" + req.url, { method: req.method, headers, body: hasBody ? Buffer.concat(chunks) : undefined });
      const response = await handleApi(request, env);
      res.writeHead(response.status, { "Content-Type": response.headers.get("content-type") || "text/plain" });
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (e) { console.error(e); res.writeHead(500); res.end("erro"); }
    return;
  }
  if (urlPath === "/") urlPath = "/index.html";
  if (!PUBLIC_FILES.has(urlPath)) { res.writeHead(404); res.end("Not found"); return; }
  fs.readFile(path.join(__dirname, urlPath), (err, data) => {
    if (err) { res.writeHead(404); res.end("Not found"); return; }
    res.writeHead(200, { "Content-Type": MIME[path.extname(urlPath)] || "application/octet-stream", "Cache-Control": urlPath.endsWith(".png") ? "public, max-age=86400" : "no-cache" });
    res.end(data);
  });
});

const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 4096 });
let nextId = 1;

wss.on("connection", (ws) => {
  const conn = {
    id: "c" + nextId++, userId: null, username: null, identity: "guest", isOwner: false,
    _raw(msg) { if (ws.readyState === 1) ws.send(msg); },
    send(data) { this._raw(JSON.stringify(data)); },
    subscribe(channel) { if (!channels.has(channel)) channels.set(channel, new Set()); channels.get(channel).add(conn); conn._subs.add(channel); },
    unsubscribe(channel) { channels.get(channel)?.delete(conn); conn._subs.delete(channel); },
    _subs: new Set()
  };
  conns.set(conn.id, conn);
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  let count = 0;
  const reset = setInterval(() => { count = 0; }, 1000);
  handlers.onConnect(conn, roomApi, env).catch(console.error);
  ws.on("message", (data) => { if (++count > 20) return; handlers.onMessage(conn, data.toString(), roomApi, env).catch(console.error); });
  ws.on("close", () => {
    clearInterval(reset); conns.delete(conn.id);
    for (const ch of conn._subs) channels.get(ch)?.delete(conn);
    handlers.onClose(conn, roomApi, env).catch(console.error);
  });
  ws.on("error", () => {});
});

setInterval(() => handlers.onTick(roomApi, env).catch(console.error), handlers.tickMs);

setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 25000);

setInterval(() => {
  const now = Date.now();
  for (const [code, r] of rooms) {
    const humansOnline = r.players.some((p) => !p.bot && p.online);
    const idle = now - (r.lastActive || 0);
    if ((!humansOnline && idle > 10 * 60 * 1000) || idle > 3 * 60 * 60 * 1000) { rooms.delete(code); channels.delete("game:" + code); }
  }
}, 60 * 1000);

server.listen(PORT, () => console.log("Trilha do Dragão rodando na porta " + PORT + (ADMIN_PASSWORD ? "" : " (ADMIN_PASSWORD não definida: painel ADM desativado)")));
