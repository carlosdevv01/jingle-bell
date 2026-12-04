import { defineConfig } from "vite";

export default defineConfig({
  server: {
    host: "::1",
    port: 8080,
    strictPort: true,
    allowedHosts: ["reverend-eclair-character.ngrok-free.dev"],
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3001",
        configure(proxy) {
          proxy.on("proxyReq", (proxyRequest, request) => {
            const host = request.headers.host;
            if (host) proxyRequest.setHeader("Host", host);
          });
        }
      }
    }
  }
});
