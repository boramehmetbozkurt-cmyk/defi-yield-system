/**
 * PM2 ecosystem configuration for the AutoCompounder keeper bot.
 *
 * Usage:
 *   npm install && npm run build
 *   pm2 start ecosystem.config.js
 *   pm2 save && pm2 startup   # persist across server reboots
 */
module.exports = {
  apps: [
    {
      name: "autocompounder-bot",
      script: "dist/index.js",
      cwd: __dirname,
      instances: 1, // NEVER run more than one instance (nonce conflicts)
      exec_mode: "fork",
      autorestart: true,
      restart_delay: 10000, // wait 10s before restarting after a crash
      max_restarts: 50, // within min_uptime window
      min_uptime: "30s",
      max_memory_restart: "300M",
      kill_timeout: 35000, // allow the 30s graceful-shutdown window
      env: {
        NODE_ENV: "production",
      },
      error_file: "logs/pm2-error.log",
      out_file: "logs/pm2-out.log",
      merge_logs: true,
      log_date_format: "YYYY-MM-DD HH:mm:ss",
      time: true,
    },
  ],
};
