import json
import sys

from playwright.sync_api import sync_playwright
from pypasser.captcha import recaptcha

START_URL = "https://agilizaobras.maringa.pr.gov.br/consulta"


def main():
    with sync_playwright() as playwright:
        browser = playwright.chromium.launch(headless=False)
        try:
            context = browser.new_context(locale="en-US")
            page = context.new_page()
            page.goto(START_URL, wait_until="domcontentloaded")
            result = recaptcha.v2.solve(
                page,
                backend="playwright",
                play=True,
                attempts=3,
                timeout=15,
            )
            if not result.is_solved:
                raise RuntimeError("O PyPasser não concluiu o desafio de áudio do reCAPTCHA.")

            token = str(result.response_token or "").strip()
            if not token:
                raise RuntimeError("O PyPasser não retornou o token de resposta do reCAPTCHA.")
        finally:
            browser.close()

        print(json.dumps({"solved": True, "token": token}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
