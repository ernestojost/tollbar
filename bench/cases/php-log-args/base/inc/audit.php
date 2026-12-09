<?php

/**
 * Writes one row to the audit log: who did what, with optional details stored as JSON.
 */
function audit_log($user_id, $action, array $details = [])
{
    $stmt = db()->prepare('INSERT INTO audit_log (user_id, action, details, created_at) VALUES (?, ?, ?, NOW())');
    $stmt->execute([(int) $user_id, (string) $action, json_encode($details)]);
}
