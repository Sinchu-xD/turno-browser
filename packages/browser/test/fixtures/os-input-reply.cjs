// Shared by the subprocess fixture and the in-memory helper used for event sequences.
module.exports = function reply({ id, op, events }, display, fault, send, exit) {
  if (op === "post") {
    if (fault === "exitPost") return exit();
    if (fault === "timeoutPost") return;
    if (fault === "killPost") send({ event: "kill" });
    if (fault === "takeOver") return send({ id, ok: false, code: "INPUT_TAKEN_OVER" });
  }
  const result = op === "hello" ? { platform: "linux", display } : { posted: events?.length };
  send({ id, ok: true, result });
};
