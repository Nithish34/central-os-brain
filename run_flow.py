import re
import sys
import time
from playwright.sync_api import sync_playwright

def main():
    print("Launching Chrome on DISPLAY :0 ...")
    p = sync_playwright().start()
    browser = p.chromium.launch(
        executable_path="/opt/google/chrome/chrome",
        headless=False,
        args=["--start-maximized", "--no-sandbox"]
    )
    context = browser.new_context(no_viewport=True)
    page = context.new_page()

    print("Step 1: Navigating to Axiom OS login page (http://localhost:5173/#login) ...")
    page.goto("http://localhost:5173/#login")
    page.wait_for_load_state("domcontentloaded")

    print("Step 2: Entering user credentials: nithishramesh1482@gmail.com ...")
    email_input = page.locator("input[type='email']")
    email_input.wait_for(state="visible", timeout=15000)
    email_input.fill("nithishramesh1482@gmail.com")

    pwd_input = page.locator("input[type='password']")
    pwd_input.fill("12345678")

    print("Step 3: Submitting login ...")
    with page.expect_response(lambda r: "/api/v1/auth/login" in r.url, timeout=30000) as response_info:
        page.locator(".login-primary-btn, button[type='submit']").click()
    
    login_res = response_info.value
    print(f"Login API responded with status {login_res.status}")

    print("Waiting for dashboard to load...")
    page.wait_for_selector(".app-layout, .app-sidebar", timeout=20000)
    print("Successfully logged in! Current URL:", page.url)
    page.wait_for_timeout(2000)

    print("Step 4: Navigating to Connections page ...")
    conn_btn = page.locator(".sidebar-nav-btn").filter(has_text="Connections")
    if conn_btn.count() > 0:
        conn_btn.first.click()
    else:
        page.goto("http://localhost:5173/#integrations")

    page.wait_for_selector(".integrations-view, .intg-card", timeout=15000)
    print("Arrived on Connections page:", page.url)
    page.wait_for_timeout(1000)

    print("Step 5: Locating Slack connector card ...")
    slack_card = page.locator(".intg-card").filter(has_text="Slack")
    slack_card.wait_for(state="visible", timeout=10000)

    # Check whether Slack is already showing Connect or Disconnect
    connect_btn = slack_card.locator(".intg-connect-btn")
    if connect_btn.count() == 0 or not connect_btn.first.is_visible():
        print("Slack card shows connected/mock state. Clicking Disconnect first to reveal Connect button...")
        disc_btn = slack_card.locator(".intg-disconnect-btn")
        if disc_btn.count() > 0:
            disc_btn.first.click()
            page.wait_for_timeout(2000)
        connect_btn = slack_card.locator(".intg-connect-btn")

    print("Clicking 'Connect' on Slack ...")
    connect_btn.first.click()

    print("Step 6: Waiting for Slack authorization page to load ...")
    page.wait_for_url(lambda u: "slack.com" in u, timeout=30000, wait_until="domcontentloaded")
    print("Slack URL reached:", page.url)
    page.wait_for_timeout(3000)

    print("Step 7: Looking for Slack workspace domain input ...")
    domain_input = page.locator("#domain, input[name='domain'], input[data-qa='signin_domain_input']").first
    domain_input.wait_for(state="visible", timeout=15000)

    print("Entering 'axiomosworkspace.slack.com' ...")
    domain_input.fill("axiomosworkspace.slack.com")
    page.wait_for_timeout(1000)

    print("Pressing Enter to proceed ...")
    domain_input.press("Enter")

    page.wait_for_load_state("domcontentloaded")
    page.wait_for_timeout(5000)
    print("Current page title:", page.title())
    print("Current page URL:", page.url)
    print("Successfully reached the workspace sign-in page!")
    page.screenshot(path="final_slack_workspace.png")

    print("Keeping browser open for user session (waiting indefinitely)...")
    try:
        while True:
            time.sleep(1)
            if not browser.is_connected():
                break
    except KeyboardInterrupt:
        pass

if __name__ == "__main__":
    main()
