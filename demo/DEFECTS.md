# Demo application: known defects

The demo application in `demo/app/` is part of this repository. Its defects were put there on purpose, so the pipeline can be shown end to end without any third-party application and without an AI model.

| ID | Defect | Where | What a correct finding must cite |
|---|---|---|---|
| DEMO-01 | Submitting the form calls an API that always answers HTTP 500. The page shows nothing to the user; the error only reaches the browser console. | `/`, subscribe form | The HTTP error and the console error captured after the click |
| DEMO-02 | The logo image has no text alternative. | `/`, header | The axe-core violation `image-alt` |


