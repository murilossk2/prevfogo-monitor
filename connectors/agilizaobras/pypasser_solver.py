import json
import sys

from playwright.sync_api import sync_playwright
from pypasser.captcha import recaptcha


def main():
    if len(sys.argv) != 2:
        raise ValueError("O endereço WebSocket do navegador é obrigatório.")

    with sync_playwright() as playwright:
        browser = playwright.chromium.connect(sys.argv[1], timeout=30_000)
        try:
            pages = [page for context in browser.contexts for page in context.pages]
            page = next(
                (candidate for candidate in pages if candidate.url.startswith("https://agilizaobras.maringa.pr.gov.br/")),
                None,
            )
            if page is None:
                raise RuntimeError("Não encontrei a página do Agiliza Obras no navegador compartilhado.")

            result = recaptcha.v2.solve(page, backend="playwright", attempts=3, timeout=15)
            if not result.is_solved:
                raise RuntimeError("O PyPasser não concluiu o reCAPTCHA.")

            token = page.locator('textarea[name="g-recaptcha-response"]').input_value().strip()
            if not token:
                raise RuntimeError("O PyPasser não preencheu o token de resposta do reCAPTCHA.")
            print(json.dumps({"solved": True}))
        finally:
            browser.close()


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
