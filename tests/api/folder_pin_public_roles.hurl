# Locking a folder is personal. The default public link still previews,
# while its download endpoints and anonymous edits are denied.
POST {{base_url}}/api/auth/login
Content-Type: application/json
{ "username": "{{username}}", "password": "{{password}}" }
HTTP 200
[Captures]
owner: jsonpath "$.access_token"

GET {{base_url}}/api/folders
Authorization: Bearer {{owner}}
HTTP 200
[Captures]
home: jsonpath "$[0].id"

POST {{base_url}}/api/folders
Authorization: Bearer {{owner}}
Content-Type: application/json
{"name":"pin-public-roles","parent_id":"{{home}}"}
HTTP 201
[Captures]
root: jsonpath "$.id"

POST {{base_url}}/api/folders
Authorization: Bearer {{owner}}
Content-Type: application/json
{"name":"inside","parent_id":"{{root}}"}
HTTP 201
[Captures]
child: jsonpath "$.id"

POST {{base_url}}/api/files/upload
Authorization: Bearer {{owner}}
[MultipartFormData]
folder_id: {{child}}
file: file,fixtures/hello.txt; text/plain
HTTP 201
[Captures]
file_id: jsonpath "$.id"

POST {{base_url}}/api/shares
Authorization: Bearer {{owner}}
Content-Type: application/json
{"item_id":"{{root}}","item_type":"folder"}
HTTP 201
[Captures]
link_id: jsonpath "$.id"
link_token: jsonpath "$.token"
[Asserts]
jsonpath "$.can_edit" == false

POST {{base_url}}/api/folders/{{root}}/pin
Authorization: Bearer {{owner}}
Content-Type: application/json
{"action":"set","pin":"001234"}
HTTP 200
[Asserts]
jsonpath "$.protected" == true
jsonpath "$.unlocked" == false

GET {{base_url}}/api/folders/{{child}}/resources
Authorization: Bearer {{owner}}
HTTP 423
[Asserts]
jsonpath "$.error_type" == "FolderPinRequired"
jsonpath "$.message" == "{{root}}"

GET {{base_url}}/api/files/{{file_id}}
Authorization: Bearer {{owner}}
Range: bytes=0-3
HTTP 423

GET {{base_url}}/api/folders/{{home}}/download
Authorization: Bearer {{owner}}
HTTP 423

POST {{base_url}}/api/folders/{{root}}/pin
Authorization: Bearer {{owner}}
Content-Type: application/json
{"action":"unlock","pin":"999999"}
HTTP 403

POST {{base_url}}/api/folders/{{root}}/pin
Authorization: Bearer {{owner}}
Content-Type: application/json
{"action":"unlock","pin":"001234"}
HTTP 200
[Asserts]
jsonpath "$.unlocked" == true

GET {{base_url}}/api/files/{{file_id}}
Authorization: Bearer {{owner}}
HTTP 200

POST {{base_url}}/api/auth/logout
Authorization: Bearer {{owner}}
HTTP 200

GET {{base_url}}/api/s/{{link_token}}
HTTP 200

GET {{base_url}}/api/auth/me
HTTP 403

GET {{base_url}}/api/files/{{file_id}}?inline=true&share={{link_id}}
Range: bytes=0-3
HTTP 206

GET {{base_url}}/api/files/{{file_id}}
Range: bytes=0-3
HTTP 403

GET {{base_url}}/api/files/{{file_id}}?share={{link_id}}
HTTP 403

GET {{base_url}}/api/folders/{{child}}/download
HTTP 403

POST {{base_url}}/api/s/{{link_token}}/edit
Content-Type: application/json
{"action":"rename_file","id":"{{file_id}}","name":"renamed.txt"}
HTTP 403

POST {{base_url}}/api/auth/login
Content-Type: application/json
{ "username": "{{username}}", "password": "{{password}}" }
HTTP 200
[Captures]
owner: jsonpath "$.access_token"

# A new web session does not inherit the previous session's unlock.
GET {{base_url}}/api/files/{{file_id}}
Authorization: Bearer {{owner}}
HTTP 423

POST {{base_url}}/api/folders/{{root}}/pin
Authorization: Bearer {{owner}}
Content-Type: application/json
{"action":"remove","pin":"001234"}
HTTP 200
[Asserts]
jsonpath "$.protected" == false

PUT {{base_url}}/api/shares/{{link_id}}
Authorization: Bearer {{owner}}
Content-Type: application/json
{"can_edit":true}
HTTP 200
[Asserts]
jsonpath "$.can_edit" == true

POST {{base_url}}/api/auth/logout
Authorization: Bearer {{owner}}
HTTP 200

GET {{base_url}}/api/s/{{link_token}}
HTTP 200

POST {{base_url}}/api/s/{{link_token}}/edit
Content-Type: application/json
{"action":"rename_file","id":"{{file_id}}","name":"renamed.txt"}
HTTP 204

# A child grant cannot edit its parent, even if the issuer owns both.
POST {{base_url}}/api/s/{{link_token}}/edit
Content-Type: application/json
{"action":"create_folder","id":"{{home}}","name":"outside"}
HTTP 404

GET {{base_url}}/api/files/{{file_id}}?share={{link_id}}
HTTP 200

POST {{base_url}}/api/auth/login
Content-Type: application/json
{ "username": "{{username}}", "password": "{{password}}" }
HTTP 200
[Captures]
owner: jsonpath "$.access_token"

PUT {{base_url}}/api/shares/{{link_id}}
Authorization: Bearer {{owner}}
Content-Type: application/json
{"can_edit":false}
HTTP 200
[Asserts]
jsonpath "$.can_edit" == false

# An old Editor URL cannot retain edit access after a downgrade.
POST {{base_url}}/api/s/{{link_token}}/edit
Content-Type: application/json
{"action":"rename_file","id":"{{file_id}}","name":"not-permitted.txt"}
HTTP 403

DELETE {{base_url}}/api/shares/{{link_id}}
Authorization: Bearer {{owner}}
HTTP 204

DELETE {{base_url}}/api/folders/{{root}}
Authorization: Bearer {{owner}}
HTTP 204
