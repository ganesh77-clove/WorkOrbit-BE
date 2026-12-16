# ProjectPulse — Full Deployment Guide
## Ubuntu Server + Node.js + MySQL + Nginx

---

## PART 1: SERVER PREPARATION

### 1.1 — Update the server
```bash
sudo apt update && sudo apt upgrade -y
```

### 1.2 — Install Node.js 20 LTS
```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs
node --version   # should show v20.x.x
npm --version
```

### 1.3 — Install MySQL
```bash
sudo apt install -y mysql-server
sudo systemctl start mysql
sudo systemctl enable mysql

# Secure the installation
sudo mysql_secure_installation
# → Set root password, remove anonymous users, disable remote root login, remove test DB
```

### 1.4 — Install Nginx
```bash
sudo apt install -y nginx
sudo systemctl start nginx
sudo systemctl enable nginx
```

### 1.5 — Install PM2 (keeps Node.js running after reboot)
```bash
sudo npm install -g pm2
```

---

## PART 2: DATABASE SETUP

### 2.1 — Create database and user
```bash
sudo mysql -u root -p
```

Inside MySQL shell, run:
```sql
CREATE DATABASE projectpulse CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE USER 'pp_user'@'localhost' IDENTIFIED BY 'YOUR_STRONG_PASSWORD_HERE';
GRANT ALL PRIVILEGES ON projectpulse.* TO 'pp_user'@'localhost';
FLUSH PRIVILEGES;
EXIT;
```

### 2.2 — Run the schema
```bash
mysql -u pp_user -p projectpulse < /path/to/schema.sql
```

Verify tables were created:
```bash
mysql -u pp_user -p -e "USE projectpulse; SHOW TABLES;"
```

You should see:
- assignments
- departments
- projects
- tasks
- time_logs
- timesheets
- users

---

## PART 3: APPLICATION DEPLOYMENT

### 3.1 — Create application directory
```bash
sudo mkdir -p /var/www/projectpulse
sudo chown $USER:$USER /var/www/projectpulse
```

### 3.2 — Copy your files to the server
From your local machine (or via SFTP/SCP):
```bash
scp -r projectpulse-server/* user@YOUR_SERVER_IP:/var/www/projectpulse/
```

Or if you're on the server already, copy files to:
```
/var/www/projectpulse/
  ├── server.js
  ├── package.json
  ├── .env              ← create this (see 3.3)
  ├── db/
  │   ├── pool.js
  │   └── schema.sql
  ├── middleware/
  │   └── auth.js
  ├── routes/
  │   ├── auth.js
  │   ├── projects.js
  │   ├── users.js
  │   └── resources.js
  └── public/
      └── index.html    ← your ProjectPulse_Web_API.html renamed to index.html
```

### 3.3 — Create the .env file
```bash
cd /var/www/projectpulse
cp .env.example .env
nano .env
```

Edit these values:
```env
PORT=3000
NODE_ENV=production
DB_HOST=localhost
DB_PORT=3306
DB_NAME=projectpulse
DB_USER=pp_user
DB_PASSWORD=YOUR_STRONG_PASSWORD_HERE
JWT_SECRET=paste-a-very-long-random-string-here-minimum-64-chars
JWT_EXPIRES_IN=8h
CORS_ORIGIN=http://YOUR_SERVER_IP
```

Generate a JWT secret:
```bash
node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
```

### 3.4 — Install dependencies
```bash
cd /var/www/projectpulse
npm install --production
```

### 3.5 — Test the server manually
```bash
node server.js
# Should print: ✅ MySQL connected
#               🚀 ProjectPulse server running on port 3000
# Press Ctrl+C to stop
```

### 3.6 — Start with PM2 (production)
```bash
cd /var/www/projectpulse
pm2 start server.js --name projectpulse
pm2 save
pm2 startup   # follow the instruction it prints to auto-start on reboot
```

Useful PM2 commands:
```bash
pm2 status          # check if running
pm2 logs projectpulse   # view live logs
pm2 restart projectpulse
pm2 stop projectpulse
```

---

## PART 4: NGINX REVERSE PROXY

### 4.1 — Create Nginx config
```bash
sudo nano /etc/nginx/sites-available/projectpulse
```

Paste this (replace YOUR_SERVER_IP or domain):
```nginx
server {
    listen 80;
    server_name YOUR_SERVER_IP;    # or your domain e.g. projectpulse.company.com

    # Increase body size limit (for file uploads)
    client_max_body_size 10M;

    # Proxy all /api requests to Node.js
    location /api/ {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header   Upgrade $http_upgrade;
        proxy_set_header   Connection 'upgrade';
        proxy_set_header   Host $host;
        proxy_set_header   X-Real-IP $remote_addr;
        proxy_set_header   X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_cache_bypass $http_upgrade;
        proxy_read_timeout 60s;
    }

    # Serve the frontend (Node.js serves static files too)
    location / {
        proxy_pass         http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header   Host $host;
        proxy_set_header   X-Real-IP $remote_addr;
        proxy_cache_bypass $http_upgrade;
    }

    # Security headers
    add_header X-Frame-Options "SAMEORIGIN";
    add_header X-Content-Type-Options "nosniff";
    add_header Referrer-Policy "strict-origin-when-cross-origin";
}
```

### 4.2 — Enable the site
```bash
sudo ln -s /etc/nginx/sites-available/projectpulse /etc/nginx/sites-enabled/
sudo nginx -t    # test config — must say "syntax is ok"
sudo systemctl reload nginx
```

### 4.3 — Configure firewall
```bash
sudo ufw allow 'Nginx HTTP'
sudo ufw allow OpenSSH
sudo ufw enable
sudo ufw status
```

---

## PART 5: VERIFY IT WORKS

Open a browser on any machine on your network:
```
http://YOUR_SERVER_IP
```

You should see the ProjectPulse login page.

Test the API:
```bash
curl http://YOUR_SERVER_IP/api/health
# → {"status":"ok","version":"2.0.0","time":"..."}
```

Default login:
- Email: admin@projectpulse.local
- Password: admin123
**Change this immediately after first login!**

---

## PART 6: OPTIONAL — HTTPS WITH SSL (Recommended for Internet access)

If you have a domain name pointing to your server:
```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d projectpulse.yourcompany.com
sudo systemctl reload nginx
```

Certbot auto-renews. Test renewal:
```bash
sudo certbot renew --dry-run
```

If only on intranet (no domain), you can generate a self-signed cert:
```bash
sudo openssl req -x509 -nodes -days 3650 -newkey rsa:2048 \
  -keyout /etc/ssl/private/projectpulse.key \
  -out /etc/ssl/certs/projectpulse.crt \
  -subj "/CN=YOUR_SERVER_IP"
```

Then update your Nginx config to use SSL (ask for help with this step).

---

## PART 7: BACKUP STRATEGY

### Automated daily MySQL backup
```bash
sudo nano /etc/cron.d/projectpulse-backup
```

Paste:
```cron
0 2 * * * root mysqldump -u pp_user -pYOUR_PASSWORD projectpulse | gzip > /var/backups/projectpulse_$(date +\%Y\%m\%d).sql.gz
# Keep last 30 days only
0 3 * * * root find /var/backups/ -name "projectpulse_*.sql.gz" -mtime +30 -delete
```

---

## QUICK REFERENCE

| What                    | Command                                      |
|-------------------------|----------------------------------------------|
| App status              | `pm2 status`                                 |
| View app logs           | `pm2 logs projectpulse`                      |
| Restart app             | `pm2 restart projectpulse`                   |
| Nginx status            | `sudo systemctl status nginx`                |
| MySQL status            | `sudo systemctl status mysql`                |
| DB login                | `mysql -u pp_user -p projectpulse`           |
| Update app              | copy new files → `pm2 restart projectpulse`  |

---

## TROUBLESHOOTING

**App won't start:**
```bash
pm2 logs projectpulse --lines 50
# Look for "MySQL connection failed" — check .env credentials
```

**Can't connect from browser:**
```bash
sudo ufw status   # check firewall
sudo nginx -t     # check nginx config
curl localhost:3000/api/health  # test locally on server
```

**MySQL error "Access denied":**
```bash
mysql -u root -p
GRANT ALL PRIVILEGES ON projectpulse.* TO 'pp_user'@'localhost';
FLUSH PRIVILEGES;
```
