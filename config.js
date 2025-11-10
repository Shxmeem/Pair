// USE ENVIRONMENT VARIABLES FOR EMAIL AND PASSWORD INSTEAD.
module.exports = {
  PREFIX: process.env.PREFIX || "IZUMIE-CONSOLE",
  DATABASE_URL: process.env.DATABASE_URL || "postgres://neondb_owner:npg_I0sqSjVt1kJm@ep-little-sea-a1kelzbo-pooler.ap-southeast-1.aws.neon.tech/neondb?sslmode=require",
  MESSAGE: process.env.MESSAGE || "Thank you for using our bot dont share your session id",
  IMAGE: process.env.IMAGE || "https://littleceo.is-a.dev/logos/08fa672fbbd4054fca44650f43639c63.jpg",
}
