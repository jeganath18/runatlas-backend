FROM node:22-alpine
USER node
EXPOSE 8080
CMD ["node","-e","require(\"http\").createServer((q,s)=>s.writeHead(503).end(\"Atlas container\")).listen(8080)"]
