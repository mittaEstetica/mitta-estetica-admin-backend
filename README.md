# mitta-estetica-admin-backend

## Anamneses online

O backend cria convites individuais de uso único, válidos por 7 dias, e guarda somente o hash do token. A rota pública retorna apenas o nome da paciente e o tipo de ficha. Na submissão, as respostas, o nome informado, a imagem da assinatura, a data/hora, o IP e o agente do navegador são gravados no PostgreSQL; as respostas também são anexadas ao cadastro do paciente.

Endpoints administrativos, todos autenticados:

- `POST /api/patient-anamnesis/links` com `{ "patientId": "...", "formType": "geral" }` para vincular a cadastro, ou `{ "patientName": "...", "formType": "geral" }` para uma ficha identificada somente por nome
- `GET /api/patient-anamnesis` lista links, estados e respostas para a área administrativa
- `GET /api/patient-anamnesis/:patientId/links`
- `POST /api/patient-anamnesis/links/:id/revoke`

Endpoints públicos:

- `GET /api/public/anamnesis/:token`
- `POST /api/public/anamnesis/:token` com respostas, nome completo, assinatura PNG e aceite da declaração

A tabela `patient_anamnesis_links` é criada automaticamente na inicialização. Configure `ALLOWED_ORIGINS` no Render com a origem exata do frontend publicado. A assinatura capturada é registrada pela própria aplicação; Adobe Acrobat Sign ou outro provedor de assinatura não está integrado nesta implementação.