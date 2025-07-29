// USE ENVIRONMENT VARIABLES FOR EMAIL AND PASSWORD INSTEAD.
module.exports = {
  PREFIX: process.env.PREFIX || "IZUMIE-CONSOLE",
  DATABASE_URL: process.env.DATABASE_URL || "postgresql://neondb_owner:npg_Nlo0HYIwJD3T@ep-royal-lake-aa8hb1m2-pooler.westus3.azure.neon.tech/neondb?sslmode=require",
  MESSAGE: process.env.MESSAGE || "Thank you for using our bot dont share your session id",
  IMAGE: process.env.IMAGE || "https://cdn.ironman.my.id/i/2iceb4.jpeg",
}
