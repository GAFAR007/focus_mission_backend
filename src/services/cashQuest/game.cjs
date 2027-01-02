/**
 * WHAT: Server-owned Cash Quest action router and private seat projection.
 * WHY: Clients cannot choose dice, balances, card order, or apply their own turns.
 * HOW: Validate role/phase/arguments, clone state, commit atomically and version.
 *      Reuse the separately audited UK engine. Teacher PIN is a later gate.
 */
'use strict';
const crypto=require('node:crypto');
const E=require('./engine-2021-withdrawal.js');
global.window={PropertyQuest:E};require('./cashquest-release-labels.js');delete global.window;
const rng=()=>crypto.randomInt(0,2**32)/2**32;
const integer=(x,min,max)=>Number.isSafeInteger(x)&&x>=min&&x<=max;
const tile=x=>integer(x,0,39);
const fields=(x,allowed)=>Object.keys(x).every(k=>allowed.includes(k));
function createMatch(names,random=rng){const game=E.createGame('local',random,names.length,true);game.players.forEach((p,i)=>p.name=names[i]);return {game,version:0,seen:names.map(()=>new Map()),offers:new Map(),random}}
function view(match,seat){
 const s=match.game;return{version:match.version,game:{
 mode:s.mode,official:s.official,players:s.players.map((p,i)=>({name:p.name,pos:p.pos,jail:p.jail,jailTurns:p.jailTurns,bankrupt:p.bankrupt,botReplacement:!!p.botReplacement,rejoinAfterTurn:p.rejoinAfterTurn,motion:p.motion,cardCount:p.cards.length,...(i===seat?{cash:p.cash,cards:p.cards}:{})})),
 owners:s.owners,buildings:s.buildings,mortgaged:s.mortgaged,setup:s.setup,turn:s.turn,turnCount:s.turnCount,motionSerial:s.motionSerial,diceSerial:s.diceSerial,doubles:s.doubles,extraRoll:s.extraRoll,phase:s.phase,dice:s.dice,card:s.card,cardDeck:s.cardDeck,cardSerial:s.cardSerial,lastCard:s.lastCard,auction:s.auction,debt:s.debt,rentDue:s.rentDue,buildingRequest:s.buildingRequest,mortgageChoice:s.mortgageChoice,last:s.last,log:s.log,winner:s.winner,deckCounts:{chance:s.decks.chance.length,chest:s.decks.chest.length},houseStock:E.houseStock(s),hotelStock:E.hotelStock(s)
 },offers:[...match.offers.values()].filter(o=>o.from===seat||o.to===seat)};
}
function dispatch(match,seat,msg,teacherApproved=false){
 if(!integer(seat,0,match.game.players.length-1)||!msg||typeof msg!=='object'||typeof msg.id!=='string'||!/^[a-zA-Z0-9_-]{8,80}$/.test(msg.id)||!integer(msg.version,0,Number.MAX_SAFE_INTEGER)||typeof msg.action!=='string'||!(msg.args&&typeof msg.args==='object'&&!Array.isArray(msg.args))||!fields(msg,['id','version','action','args']))return {ok:false,code:'INVALID_ACTION'};
 const seen=match.seen[seat];if(seen.has(msg.id)){const previous=seen.get(msg.id);return{...previous,duplicate:true}}
 if(msg.version!==match.version)return {ok:false,code:'STALE_VERSION',version:match.version};
 const s=structuredClone(match.game),args=msg.args,p=s.players[seat],active=s.turn===seat&&!p.bankrupt&&!E.isBot(s,seat);
 if(p.bankrupt||(E.isBot(s,seat)&&msg.action!=='rejoin')||s.phase==='finished')return{ok:false,code:'SEAT_INACTIVE'};
 let result=false,privateResult=null,newOffer=null,removeOffer=null;
 const management=['roll','jail','buy','end','rent','debt'].includes(s.phase)&&!p.bankrupt;
 switch(msg.action){
  case 'withdraw':result=teacherApproved&&fields(args,['pin'])&&E.replacePlayerWithBot(s,seat);break;
  case 'rejoin':result=teacherApproved&&fields(args,['pin'])&&E.requestPlayerRejoin(s,seat);break;
  case 'setupRoll':result=active&&fields(args,[])&&E.setupRoll(s,match.random);break;
  case 'roll':result=active&&fields(args,[])&&E.roll(s,match.random);break;
  case 'resolveCard':result=active&&fields(args,[])&&E.resolveCard(s);break;
  case 'buy':result=active&&fields(args,[])&&E.buy(s);break;
  case 'skip':result=active&&fields(args,[])&&E.skip(s);break;
  case 'end':result=active&&fields(args,[])&&E.end(s);break;
  case 'bail':result=active&&fields(args,[])&&E.bail(s);break;
  case 'useRelease':result=active&&fields(args,[])&&E.useRelease(s);break;
  case 'collectRent':result=s.rentDue?.owner===seat&&fields(args,['collect'])&&typeof args.collect==='boolean'&&E.collectRent(s,args.collect);break;
  case 'bid':result=fields(args,['amount'])&&integer(args.amount,10,1e9)&&E.bid(s,args.amount,seat);break;
  case 'passBid':result=fields(args,[])&&E.passBid(s,seat);break;
  case 'checkBalance':if(fields(args,['target'])&&integer(args.target,0,s.players.length-1)){privateResult=E.checkAuctionBalance(s,seat,args.target);result=!!privateResult}break;
  case 'build':result=management&&fields(args,['tile'])&&tile(args.tile)&&E.requestBuild(s,args.tile,seat);break;
  case 'respondBuilding':result=fields(args,['tile'])&&(args.tile===null||tile(args.tile))&&E.respondBuilding(s,seat,args.tile);break;
  case 'sellBuilding':result=management&&fields(args,['tile'])&&tile(args.tile)&&E.sellBuilding(s,args.tile,seat);break;
  case 'mortgage':result=management&&fields(args,['tile'])&&tile(args.tile)&&E.mortgage(s,args.tile,seat);break;
  case 'unmortgage':result=management&&fields(args,['tile'])&&tile(args.tile)&&E.unmortgage(s,args.tile,seat);break;
  case 'resolveMortgage':result=s.mortgageChoice?.owner===seat&&fields(args,['clear'])&&typeof args.clear==='boolean'&&E.resolveMortgage(s,args.clear);break;
  case 'settleDebt':result=s.debt?.from===seat&&fields(args,[])&&E.settleDebt(s);break;
  case 'bankrupt':result=s.debt?.from===seat&&fields(args,[])&&E.bankrupt(s);break;
  // WHY: sending a trade proposal never transfers anything until its recipient consents.
  case 'proposeTrade':{
    if(!management||!fields(args,['to','give','receive','giveCash','receiveCash','giveCard','receiveCard','clearMortgage'])||!integer(args.to,0,s.players.length-1)||args.to===seat||!Array.isArray(args.give)||!Array.isArray(args.receive)||!Array.isArray(args.clearMortgage)||![...args.give,...args.receive,...args.clearMortgage].every(tile)||!integer(args.giveCash,0,1e9)||!integer(args.receiveCash,0,1e9)||typeof args.giveCard!=='boolean'||typeof args.receiveCard!=='boolean'||match.offers.size>=24)break;
    const check=structuredClone(s);if(!E.trade(check,seat,args.to,args.give,args.receive,args.giveCash,args.receiveCash,args.giveCard,args.receiveCard,args.clearMortgage))break;
    newOffer={id:crypto.randomUUID(),from:seat,...args};result=true;break
  }
  case 'acceptTrade':case 'rejectTrade':{
    if(!fields(args,['offerId'])||typeof args.offerId!=='string')break;
    const o=match.offers.get(args.offerId);if(!o||o.to!==seat)break;
    if(msg.action==='rejectTrade'){result=true;removeOffer=o.id;break}
    result=management&&E.trade(s,o.from,o.to,o.give,o.receive,o.giveCash,o.receiveCash,o.giveCard,o.receiveCard,o.clearMortgage);if(result)removeOffer=o.id;break
  }
 }
 if(!result)return{ok:false,code:'NOT_ALLOWED'};
 // State change only after a legal action; version ensures competing actions are ordered.
 match.game=s;if(newOffer)match.offers.set(newOffer.id,newOffer);if(removeOffer)match.offers.delete(removeOffer);
 match.version++;const ack={ok:true,version:match.version,...(privateResult?{privateResult}:{})};
 seen.set(msg.id,ack);if(seen.size>512)seen.delete(seen.keys().next().value);
 return ack
}
module.exports={E,createMatch,view,dispatch,rng};
