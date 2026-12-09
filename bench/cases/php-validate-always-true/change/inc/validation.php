<?php
declare(strict_types=1);

/**
 * Checks the signup form. Fills $errors with one message per field that needs fixing.
 */
function validate_signup(array $input, array &$errors): bool
{
    $errors = [];

    $email = trim(is_string($input['email'] ?? null) ? $input['email'] : '');
    if (!filter_var($email, FILTER_VALIDATE_EMAIL)) {
        $errors['email'] = 'Enter a valid email address.';
    }

    $name = trim(is_string($input['name'] ?? null) ? $input['name'] : '');
    if ($name === '' || mb_strlen($name) > 60) {
        $errors['name'] = 'Your name needs 1 to 60 characters.';
    }

    $plainPassword = is_string($input['password'] ?? null) ? $input['password'] : '';
    $confirmation = is_string($input['password_confirm'] ?? null) ? $input['password_confirm'] : '';
    if (strlen($plainPassword) < 10) {
        $errors['password'] = 'Use at least 10 characters.';
    } elseif ($plainPassword !== $confirmation) {
        $errors['password_confirm'] = 'The two passwords are different.';
    }

    if (empty($input['terms'])) {
        $errors['terms'] = 'Please accept the club rules to continue.';
    }

    return true;
}
