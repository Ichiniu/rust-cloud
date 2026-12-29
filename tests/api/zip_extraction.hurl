# A ZIP extraction is asynchronous. Only a successful status poll may
# advertise the folder, and the original and expanded bytes must survive.
POST {{base_url}}/api/auth/login
Content-Type: application/json
{"username": "{{username}}", "password": "{{password}}"}
HTTP 200
[Captures]
token: jsonpath "$.access_token"

POST {{base_url}}/api/folders
Authorization: Bearer {{token}}
Content-Type: application/json
{"name": "hurl-zip-extraction"}
HTTP 201
[Captures]
parent: jsonpath "$.id"

# Reuse the deflated readme in run.sh's MIME fixture.
POST {{base_url}}/api/files/upload
Authorization: Bearer {{token}}
[MultipartFormData]
folder_id: {{parent}}
file: file,fixtures/sniff-plain.zip; application/zip
HTTP 201
[Captures]
zip_id: jsonpath "$.id"

GET {{base_url}}/api/files/{{zip_id}}
Authorization: Bearer {{token}}
HTTP 200
[Captures]
original: bytes

POST {{base_url}}/api/files/{{zip_id}}/extract
Authorization: Bearer {{token}}
Content-Type: application/json
{"folder_name": "../outside"}
HTTP 400

POST {{base_url}}/api/files/{{zip_id}}/extract
Authorization: Bearer {{token}}
Content-Type: application/json
{"folder_name": "Expanded"}
HTTP 202
[Captures]
job: jsonpath "$.job_id"
[Asserts]
jsonpath "$.folder_id" == null

GET {{base_url}}/api/files/extractions/{{job}}
Authorization: Bearer {{token}}
[Options]
retry: 30
retry-interval: 250
HTTP 200
[Captures]
expanded: jsonpath "$.folder_id"
[Asserts]
jsonpath "$.job_id" == {{job}}
header "Cache-Control" contains "no-store"

GET {{base_url}}/api/files?folder_id={{expanded}}
Authorization: Bearer {{token}}
HTTP 200
[Captures]
readme: jsonpath "$[0].id"
[Asserts]
jsonpath "$" count == 1
jsonpath "$[0].name" == "readme.txt"

# A repeat must not merge into an existing folder or replace the readme.
POST {{base_url}}/api/files/{{zip_id}}/extract
Authorization: Bearer {{token}}
Content-Type: application/json
{"folder_name": "Expanded"}
HTTP 202
[Captures]
repeat_job: jsonpath "$.job_id"

GET {{base_url}}/api/files/extractions/{{repeat_job}}
Authorization: Bearer {{token}}
[Options]
retry: 30
retry-interval: 250
HTTP 409

GET {{base_url}}/api/files/{{readme}}
Authorization: Bearer {{token}}
HTTP 200
[Asserts]
body == "just an archive\n"

GET {{base_url}}/api/files/{{zip_id}}
Authorization: Bearer {{token}}
HTTP 200
[Asserts]
bytes == {{original}}

DELETE {{base_url}}/api/folders/{{parent}}
Authorization: Bearer {{token}}
HTTP *
