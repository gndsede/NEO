-- Perfil "Colaborador" passa a se chamar "Fornecedor": o usuário vinculado a
-- uma empreiteira só acessa o Hub do Fornecedor. Rename preserva os registros.
ALTER TYPE "UserProfile" RENAME VALUE 'COLLABORATOR' TO 'SUPPLIER';
