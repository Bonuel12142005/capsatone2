<?php
declare(strict_types=1);

final class InitialAdminProvisioning
{
    public static function validate(string $username, string $email, string $password): array
    {
        $username = trim($username);
        $email = strtolower(trim($email));
        if (!preg_match('/^[a-zA-Z0-9_]{3,50}$/D', $username)
            || strlen($email) > 100 || !filter_var($email, FILTER_VALIDATE_EMAIL)) {
            throw new InvalidArgumentException('Set a valid administrator username and email in the CLI environment.');
        }
        if (strlen($password) < 20 || strlen($password) > 72
            || trim($password) === '' || str_contains($password, "\0")) {
            throw new InvalidArgumentException('Set a unique random administrator password of 20 to 72 bytes in the CLI environment.');
        }
        return [$username, $email, $password];
    }

    public static function provision(PDO $db, string $username, string $email, string $password): bool
    {
        [$username, $email, $password] = self::validate($username, $email, $password);
        $hash = password_hash($password, PASSWORD_BCRYPT);

        $db->beginTransaction();
        try {
            // The singleton primary key serializes concurrent first-admin attempts.
            $claim = $db->exec('INSERT INTO initial_admin_provisioning (id)
                SELECT 1 WHERE NOT EXISTS (SELECT 1 FROM initial_admin_provisioning)
                AND NOT EXISTS (SELECT 1 FROM users)');
            if ($claim !== 1) {
                $db->rollBack();
                return false;
            }

            $insert = $db->prepare("INSERT INTO users (username, email, password_hash, role, status, email_verified_at)
                SELECT ?, ?, ?, 'admin', 'active', CURRENT_TIMESTAMP
                WHERE NOT EXISTS (SELECT 1 FROM users)");
            $insert->execute([$username, $email, $hash]);
            if ($insert->rowCount() !== 1) {
                $db->rollBack();
                return false;
            }

            $db->commit();
            return true;
        } catch (Throwable $error) {
            if ($db->inTransaction()) {
                $db->rollBack();
            }
            throw $error;
        }
    }
}
