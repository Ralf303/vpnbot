// All mutable values come from the private chat state, never from public HTML.
export const widgetHtml = `<style>
*{box-sizing:border-box}
body{margin:0;padding:13px;font:14px system-ui;color:var(--tg-theme-text-color,#182537);--muted:var(--tg-theme-hint-color,#647487);--bg:var(--tg-theme-secondary-bg-color,#f0f3f6);--a:var(--tg-theme-button-color,#1773d4)}
.row,button,.tabs,.chart,.tiles{display:flex;align-items:center;justify-content:space-between;gap:6px}
.logo{display:flex;gap:7px;align-items:center;font-size:17px;font-weight:750;letter-spacing:-.4px}
small,.hint{color:var(--muted);font-size:12px}
button{margin:0;justify-content:center;flex:1;background:var(--bg);color:inherit;border:0;border-radius:11px;font:600 13px system-ui;padding:9px 5px}
button:active{transform:scale(.97)}
#refresh{font-size:21px;flex:none;width:36px;height:34px}
.tabs{margin:12px 0;background:var(--bg);padding:3px;border-radius:12px}
.tabs button{padding:7px 3px;border-radius:9px}
.on,.primary{background:var(--a);color:var(--tg-theme-button-text-color,white)}
.hero{padding:13px;border-radius:16px;background:linear-gradient(124deg,#11233f,#124550);color:#fff}
.hero small{color:#c0d8e2}
.big{font-weight:730;font-size:25px;letter-spacing:-.8px}
.chart{align-items:flex-end;margin-top:8px;gap:9px}
.day{flex:1;text-align:center;font-size:11px;color:#b8dadd}
.column{background:#448d95;border-radius:4px 4px 2px 2px;margin:0 auto 4px;width:86%}
.day:last-child .column,.fill{background:#62f5c5}
.tiles{margin:11px 0;text-align:center}
.tiles div{flex:1}
.tiles b{display:block;font-size:20px}
.track{background:#ffffff33;height:7px;border-radius:8px;overflow:hidden;margin:12px 0}
.fill{height:100%;border-radius:8px}
.line{padding:7px 0;font-size:13px}
.line b{font-variant-numeric:tabular-nums}
#note{min-height:17px;text-align:center;margin:7px 0 0}
@media(max-width:290px){body{padding:8px}.tiles small,.hint{font-size:10px}.chart{gap:4px}button,.line{font-size:12px}.logo{font-size:15px}.big{font-size:21px}.row{flex-wrap:wrap}}
</style>
<div class="row"><div><div class="logo"><svg width="20" height="22" viewBox="0 0 20 22"><path d="M10 1L19 4V10Q19 17 10 21Q1 17 1 10V4Z" fill="#16af95"/><path d="M5 10l3 3 6-6" fill="none" stroke="white" stroke-width="2.2"/></svg>Cloak VPN</div><small id="time"></small></div><button id="refresh" onclick="ask('refresh')">↻</button></div>
<div class="tabs"><button id="tab0" onclick="draw(0)">Обзор</button><button id="tab1" onclick="draw(1)">Переезд</button></div>
<div id="main"></div>
<div class="row"><button id="left" onclick="ask(tab?'left':'search')"></button><button class="primary" id="right" onclick="ask(tab?'ms':'menu')"></button></div>
<div class="hint" id="note"></div>
<script>
var W=TelegramWidget,d=JSON.parse(W.chatData),tab=0,busy=false;
function el(id){return document.getElementById(id)}
function line(k,v){return '<div class="row line"><span>'+k+'</span><b>'+v+'</b></div>'}
function tile(k,v){return '<div><b>'+v+'</b><small>'+k+'</small></div>'}
function draw(i){
 tab=i;el('tab0').className=i?'':'on';el('tab1').className=i?'on':'';
 el('time').textContent=d.time+' МСК';el('note').textContent='';
 var h='<div class="hero">',pct=d.total?Math.round(d.moved*100/d.total):0;
 if(!i){
  var a=d.week.map(function(x){return x[1]}),max=Math.max(.01,...a);
  h+='<small>Трафик за 7 дней · ГБ</small><div class="row"><b class="big">'+a.reduce(function(x,y){return x+y},0).toFixed(1)+'</b><small>Сегодня '+a[6].toFixed(1)+'</small></div><div class="chart">';
  d.week.forEach(function(x){h+='<div class="day"><div class="column" style="height:'+Math.max(2,Math.round(51*x[1]/max))+'px"></div>'+x[0]+'</div>'});
  h+='</div><small>По завершённым сессиям</small></div><div class="tiles">'+tile('Telegram',d.users)+tile('Активные',d.active)+tile('Истекли',d.expired)+'</div>';
  h+=line('Онлайн · новая Москва',d.online==null?'—':d.online)+line('Онлайн · старая Москва',d.old==null?'—':d.old);
 }else{
  h+='<small>OpenVPN · новая Москва</small><div class="row"><b class="big">'+pct+'%</b><b>'+d.moved+' из '+d.total+'</b></div><div class="track"><div class="fill" style="width:'+pct+'%"></div></div><small>Осталось профилей · '+(d.total-d.moved)+'</small></div>';
  h+='<div class="tiles">'+tile('Выдано',d.sent)+tile('Входили',d.used)+tile('Без входа',d.moved-d.used)+'</div>';
  h+=line('WireGuard',d.wg+' из '+d.game)+line('Рассылка',d.mail);
  if(d.until)h+=line('Отключение',d.until+' МСК');
 }
 el('main').innerHTML=h;el('left').textContent=i?'Остались · '+d.remaining:'Найти клиента';el('right').textContent=i?'Подробнее':'Управление';
}
function ask(k){
 if(busy)return;busy=true;el('note').textContent='Загружаю…';
 W.request('adm:'+k).then(function(a){
   busy=false;
   if(k==='refresh'){d=JSON.parse(a.result);draw(tab)}
   el('note').textContent=k==='refresh'?'Обновлено':'Открыто в чате ↓'
 }).catch(function(){busy=false;el('note').textContent='Повтори через несколько секунд'})
}
W.onEvent('chatDataChanged',function(){d=JSON.parse(W.chatData);draw(tab)});
draw(0);W.ready();
</script>`;
