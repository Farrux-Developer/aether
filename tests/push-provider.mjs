// Loaded ONLY in the test server process. Simulate the provider after web-push
// signs and encrypts the request. No push request may leave the test process.
import https from "node:https";
import { EventEmitter } from "node:events";
import { appendFileSync, readFileSync } from "node:fs";
const original = https.request;
https.request = function (options, cb, ...rest) {
  if (options.hostname !== "fcm.googleapis.com")
    return original.call(this, options, cb, ...rest);
  const req = new EventEmitter();
  req.write = (body) => {
    appendFileSync(
      process.env.TEST_PUSH + "/requests",
      JSON.stringify({
        path: options.path,
        authorization: options.headers.Authorization,
        body: body.toString("base64"),
      }) + "\n",
    );
  };
  req.end = () => {
    const response = new EventEmitter();
    response.statusCode = Number(
      readFileSync(process.env.TEST_PUSH + "/status", "utf8"),
    );
    response.headers = {};
    cb(response);
    response.emit("end");
  };
  return req;
};
