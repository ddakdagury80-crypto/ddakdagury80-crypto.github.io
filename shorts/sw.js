/* 쇼핑쇼츠 메이커 — 홈 화면에 앱처럼 설치했을 때 오프라인에서도 열리도록 돕는 서비스 워커 */
var CACHE_NAME = 'shopping-shorts-maker-v10';
var CORE = ['./', './index.html', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png',
  './actors/soojin.webp', './actors/jiyeon.webp', './actors/yuna.webp', './actors/seoyeon.webp', './actors/hayoung.webp',
  './actors/donghyun.webp', './actors/minjun.webp', './actors/taehyun.webp', './actors/chaeyoung.webp', './actors/junho.webp', './actors/youngho.webp',
  './actors/soojin.mp4', './actors/jiyeon.mp4', './actors/yuna.mp4', './actors/donghyun.mp4', './actors/minjun.mp4', './actors/youngho.mp4',
  './actors/soojin_food.mp4', './actors/yuna_food.mp4', './actors/minjun_use.mp4', './actors/donghyun_use.mp4'];

self.addEventListener('install', function(event){
  event.waitUntil(
    caches.open(CACHE_NAME).then(function(cache){
      return cache.addAll(CORE).catch(function(){});
    }).then(function(){ return self.skipWaiting(); })
  );
});

self.addEventListener('activate', function(event){
  event.waitUntil(
    caches.keys().then(function(keys){
      return Promise.all(keys.filter(function(k){ return k !== CACHE_NAME; }).map(function(k){ return caches.delete(k); }));
    }).then(function(){ return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function(event){
  if(event.request.method !== 'GET') return;
  var url;
  try{ url = new URL(event.request.url); }catch(e){ return; }
  if(url.origin !== self.location.origin) return;
  // HTML/문서(index.html)는 브라우저 HTTP 디스크 캐시(깃허브 페이지 10분 캐시)까지 건너뛰고 항상 최신 서버 파일을 받는다
  var isDoc = event.request.mode === 'navigate' || /\/index\.html$/i.test(url.pathname) || /\/shorts\/?$/i.test(url.pathname);
  var fetchOpts = isDoc ? { cache: 'no-store' } : undefined;
  // 네트워크 우선, 끊겼을 때만 캐시로 (업데이트가 바로 반영되고 오프라인에서도 열림)
  event.respondWith(
    fetch(event.request, fetchOpts).then(function(res){
      if(res && res.ok && res.type === 'basic'){
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function(cache){ cache.put(event.request, copy); }).catch(function(){});
      }
      return res;
    }).catch(function(){
      return caches.match(event.request).then(function(hit){
        return hit || caches.match('./index.html');
      });
    })
  );
});
