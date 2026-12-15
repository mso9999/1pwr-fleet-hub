# Unclosed trips/missions: host scheduling (installed DISABLED)

Nothing here is installed or enabled by the deploy. The default scheduler is the GitHub workflow
`.github/workflows/unclosed-archive.yml`, whose cron is commented out. Use ONE of the three, only
after Matt's OK, and only once the settings in `docs/UNCLOSED_ARCHIVE.md` are in the server `.env`.

## systemd (EC2)

```bash
sudo cp deployment/unclosed-archive/unclosed-archive.{service,timer} /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now unclosed-archive.timer
# check: systemctl list-timers unclosed-archive.timer
# undo:  sudo systemctl disable --now unclosed-archive.timer
```

## crontab (alternative)

```cron
# 06:45 UTC daily. Needs DRAFT_CLEANUP_SECRET in the environment of the crontab user.
# 45 6 * * * curl -fsS -X POST -H "X-API-Key: $DRAFT_CLEANUP_SECRET" --max-time 180 http://127.0.0.1:3100/api/sync/unclosed-archive
```

Both call the same endpoint as the workflow. Add `?dryRun=1` to the URL to send and change nothing.
