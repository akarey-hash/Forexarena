# Forex Arena

PDF shop paid by M-Pesa, to your phone number (default) or by STK Push.

## Using your mobile number
1. In `.env` set `PAYMENT_MODE=manual`, `PAY_NUMBER` and `PAY_NAME`.
2. A buyer sends the money, then enters their M-Pesa code on the site.
3. You open `/admin`, find that code in your M-Pesa messages, check the amount, and press **Approve**.
   Never approve from a screenshot or a forwarded message: they can be faked.
4. The buyer's page then shows the download button.

The site does not alert you to new orders, so check `/admin` or watch for M-Pesa messages.

## 1. Try it on your computer
1. Install Node.js (LTS) from nodejs.org.
2. Unzip this folder and open a terminal inside it.
3. Run `npm install`.
4. Copy `.env.example` to `.env` and set `ADMIN_PASSWORD` and `PAY_NUMBER`.
5. Run `npm start`.
6. Shop: http://localhost:3000. Attach PDFs: http://localhost:3000/admin

With `PAYMENT_MODE=stk` and `DEMO_MODE=true`, every payment "succeeds" after a few seconds and no money moves.
**Never leave demo mode on for a public site: anyone could download for free.**

## 2. Later: automatic payments (Till or Paybill)
Set `PAYMENT_MODE=stk`, then:
1. Create an account at developer.safaricom.co.ke, create an app with M-Pesa Express,
   and copy the consumer key and secret.
2. To test, use `MPESA_ENV=sandbox`, shortcode `174379` and the sandbox passkey shown on the portal.
3. To take real money you need your own Paybill or Till, then "Go Live" on the portal
   to get production credentials and the passkey.
4. In `.env` set `DEMO_MODE=false`, `BASE_URL`, `CALLBACK_SECRET` and the M-Pesa values.
   For live payments set `MPESA_ENV=production`.
   For a Till: `MPESA_TYPE=till`, `MPESA_SHORTCODE` = the store/head office number Safaricom
   gave you, `MPESA_TILL_NUMBER` = your till.

## 3. Put it online
Use any Node.js host or VPS with HTTPS.
- Build command `npm install`, start command `npm start`.
- Add the `.env` values in the host's environment settings.
- **Use a persistent disk and point `DATA_DIR` to it.** On hosts without one (many free tiers),
  your PDFs and orders are erased on every restart.
- Run a single instance, and back up the data folder regularly.
- Then buy a domain (for example forexarena.co.ke, if available) and point it at the host.

## Good to know
- Download links allow 5 downloads within 7 days.
- If a buyer paid but has no file, check your M-Pesa statement, then use "Mark paid" or
  "New link" in the admin page and send them the link.
- Only sell material you wrote or have the right to resell.
- You will be storing customers' phone numbers: check your duties under Kenya's Data Protection Act.
