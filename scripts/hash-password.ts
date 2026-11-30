import { hashPassword } from "../lib/auth";

const password = process.argv[2] ?? process.env.PASSWORD;
if (!password || password.length < 12) {
  console.error("Usage: npm run auth:hash-password -- '<password of 12+ characters>'");
  process.exit(1);
}
console.log(hashPassword(password));
