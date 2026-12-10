import json
import sys

import ddddocr


def main():
    image = sys.stdin.buffer.read()
    if not image:
        raise ValueError("Nenhuma imagem de CAPTCHA foi recebida.")

    beta_model = "--beta" in sys.argv[1:]
    ocr = ddddocr.DdddOcr(show_ad=False, beta=beta_model)
    result = ocr.classification(image)
    print(json.dumps({"text": str(result).strip(), "model": "beta" if beta_model else "default"}))


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(1)
