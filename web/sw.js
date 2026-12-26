// A stream always needs the host. Never cache credentials, previews or API traffic.
self.addEventListener("fetch", event => {
  const {request} = event;
  if (request.mode !== "navigate" || new URL(request.url).pathname !== "/") return;
  event.respondWith(fetch(request).catch(() => new Response(
    "Xshare cannot reach your desktop. Check your connection and reload.",
    {status: 503, headers: {"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"}}
  )));
});
