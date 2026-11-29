/** Fixed synthetic task payload. It has no signing key, job seeker facts,
 * browser control, or employer destination. */
if (process.env.OPENAPPLY_OWNER_MODE !== "synthetic") {
  throw new Error("Synthetic owner probe requires an isolated owner task");
}
process.stdout.write("Synthetic owner runtime entered and exited without employer access\n");
