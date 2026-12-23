/** `fake-app-server` on a loaded machine: it reads its first request only after 2.2 seconds. */
await new Promise(resolve => setTimeout(resolve, 2200));
await import('./fake-app-server.js');
