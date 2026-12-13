# Put the admission portal on the internet

You need: a GitHub account (free), a Render account (render.com), and a Gmail App Password for email.
Hosting costs about US$7 a month (Render "Starter"). The paid plan is needed because the free plan
erases your applications and photos whenever it restarts, and it blocks outgoing email.

## 1. Put the project on GitHub (from Termux)
```
cd ~/admission
pkg install git -y
git config --global user.name "Your Name"
git config --global user.email "you@example.com"
git init && git add . && git commit -m "Admission portal"
```
On github.com create a **private** repository (no README). Create a token at
github.com/settings/tokens (classic, tick `repo`). Then:
```
git branch -M main
git remote add origin https://github.com/YOURNAME/admission-portal.git
git push -u origin main
```
Username = your GitHub name. Password = the token.  (`.env` is never uploaded, so your secrets stay private.)

## 2. Create the service on Render
1. Sign in at render.com with GitHub. Tap **New +**, then **Blueprint**, then choose your repository.
2. Fill in the values it asks for:
   - `SCHOOL_NAME`: your school's name
   - `ADMIN_PASSWORD`: a long, private password
   - `SMTP_USER` and `SMTP_PASS`: your Gmail address and the 16-letter App Password
   - `PUBLIC_URL`: leave blank for now
3. Tap **Apply**. After a few minutes you get an address like `https://school-admission-portal.onrender.com`.
4. Open the service's **Environment** tab, set `PUBLIC_URL` to that address, and save. It restarts.

## 3. Your own web address (optional)
Render service, **Settings**, **Custom Domains**, add `admissions.yourschool.ug`. Add the DNS record Render
shows at your domain registrar. HTTPS is automatic. Then update `PUBLIC_URL` to the new address.

## 4. Check it works
1. Open the address and send a test application.
2. Sign in at `/admin.html` (username `admin`). **Settings**, **Send test email**.
3. Admit the test application and check the email, the PDF letter and the tracking page.

## Other hosts
The included `Dockerfile` works on Fly.io, Railway or any VPS. Keep the data folder (`DATA_DIR`) on a
persistent disk and run only **one** copy of the app.

## Good to know
- Back up regularly: admin **Export to Excel** gives the applications. The disk holds photos and results.
- Staff are signed out when the app restarts. That is normal.
- To update later: change files, then `git add . && git commit -m "update" && git push`. Render redeploys.
- Do not share `.env` or your App Password with anyone.
