const expectedFixture = { version: 1, kind: "openapply-synthetic-gateway", employerSubmission: false };

export async function runSyntheticGatewayDrill(baseUrl, token, fetchOnce = fetch) {
  const destination = new URL(baseUrl);
  if (destination.protocol !== "http:" || !destination.hostname
    || destination.pathname !== "/" || destination.search || destination.hash
    || destination.username || destination.password
    || typeof token !== "string" || !/^[\x21-\x7e]{32,}$/.test(token)) {
    throw new Error("Synthetic gateway drill configuration unavailable");
  }
  const fixtureUrl = new URL("/synthetic/fixture", destination);
  const request = (method, authenticated) => fetchOnce(fixtureUrl, {
    method,
    headers: authenticated ? { "x-openapply-drill-token": token } : {},
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
  });
  const denied = await request("GET", false);
  if (denied.status !== 403) throw new Error("Gateway accepted an unauthenticated read");
  const read = await request("GET", true);
  if (read.status !== 200 || read.url !== fixtureUrl.href
    || JSON.stringify(await read.json()) !== JSON.stringify(expectedFixture)) {
    throw new Error("Gateway synthetic fixture read failed");
  }
  const head = await request("HEAD", true);
  if (head.status !== 200 || head.url !== fixtureUrl.href || await head.text() !== "") {
    throw new Error("Gateway synthetic fixture HEAD failed");
  }
  const rejectedPost = await request("POST", true);
  if (rejectedPost.status !== 405) throw new Error("Gateway accepted a POST");
}

if (process.env.OPENAPPLY_SYNTHETIC_GATEWAY_DRILL_CLIENT === "1") {
  const configured = new URL(process.env.OPENAPPLY_SYNTHETIC_GATEWAY_URL);
  if (configured.port !== "8080" || !/^internal-[a-z0-9-]+\.[a-z0-9-]+\.elb\.amazonaws\.com$/.test(configured.hostname)) {
    throw new Error("Private gateway address unavailable");
  }
  await runSyntheticGatewayDrill(process.env.OPENAPPLY_SYNTHETIC_GATEWAY_URL,
    process.env.OPENAPPLY_SYNTHETIC_GATEWAY_TOKEN);
  process.stdout.write("Synthetic private gateway drill passed\n");
}
