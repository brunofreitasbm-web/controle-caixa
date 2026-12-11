-- Migration: Remove tabelas de Pós-visita, Indicações (voucher VIP) e Aniversários
-- Date: 2026-12-11
--
-- Contexto: o fluxo de mensagens de WhatsApp (pós-visita, indicações da Ação 2
-- e parabéns de aniversário) foi removido do app (webapp, rotas e schema).
-- Esta migration apaga permanentemente as tabelas e os dados associados.
--
-- ATENÇÃO: destrutivo e IRREVERSÍVEL. Rode manualmente contra o banco de
-- produção, depois de tirar backup/export das tabelas se quiser guardar o
-- histórico (importações do relatório, indicadores/vouchers, aniversariantes).

DROP TABLE IF EXISTS pos_visita_registros;
DROP TABLE IF EXISTS pos_visita_indicadores;
DROP TABLE IF EXISTS pos_visita_indicacoes;
DROP TABLE IF EXISTS aniversarios_registros;
