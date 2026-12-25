/** Saves signin_dive.py's made-up login in a made-up home: signin_login.ts <home> <address>. */
import "./offline.ts";
import { LoginStore } from "../../portal/server/gateway/auth/logins-store.ts";
const [home, uri] = process.argv.slice(2) as [string, string];
console.log(JSON.stringify(new LoginStore(home).saveFromApi({ label: "Pretend shop", username: "ann@example.test", password: "made-up-Passw0rd-77", totp_secret: "JBSWY3DPEHPK3PXP", uris: [uri] })));
process.exit(0);
