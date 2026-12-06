<?php
declare(strict_types=1);

require_once __DIR__ . '/BillingProblem.php';

final class BillingProofStore
{
    private const MAX_BYTES = 2 * 1024 * 1024;
    private const MAX_DIMENSION = 4096;
    private const MAX_PIXELS = 6000000;
    private string $root;

    public function __construct(string $directory)
    {
        $portable = str_replace(chr(92), '/', $directory);
        $absolute = !str_starts_with($portable, '//') && preg_match('~^(?:/|[A-Za-z]:/)~', $portable) === 1;
        $root = $absolute ? realpath($directory) : false;
        if ($root === false || !is_dir($root) || !is_readable($root) || !is_writable($root)
            || !extension_loaded('gd') || !class_exists('finfo')) {
            throw new BillingProblem(503, 'Private payment proof storage is unavailable.');
        }

        $normalize = static function (string $path): string {
            $path = rtrim(str_replace(chr(92), '/', $path), '/');
            return PHP_OS_FAMILY === 'Windows' ? strtolower($path) : $path;
        };
        $location = $normalize($root);
        foreach ([dirname(__DIR__, 2), (string)($_SERVER['DOCUMENT_ROOT'] ?? '')] as $public) {
            $real = $public !== '' ? realpath($public) : false;
            if ($real === false) continue;
            $boundary = $normalize($real);
            if ($location === '' || $location === $boundary
                || str_starts_with($location, $boundary . '/')
                || str_starts_with($boundary, $location . '/')) {
                throw new BillingProblem(503, 'Payment proofs require a dedicated private directory.');
            }
        }
        $this->root = $root;
    }

    /** @return array{bytes:string,mime:string} */
    public function sanitizeUpload(array $file): array
    {
        if (($file['error'] ?? null) !== UPLOAD_ERR_OK || !is_string($file['tmp_name'] ?? null)
            || !is_uploaded_file($file['tmp_name'])) {
            throw new BillingProblem(422, 'A JPEG or PNG payment proof is required.');
        }
        $bytes = file_get_contents($file['tmp_name'], false, null, 0, self::MAX_BYTES + 1);
        if ($bytes === false || $bytes === '' || strlen($bytes) > self::MAX_BYTES) {
            throw new BillingProblem(422, 'Payment proof must be at most 2 MiB.');
        }
        $mime = (new finfo(FILEINFO_MIME_TYPE))->buffer($bytes);
        $size = @getimagesizefromstring($bytes);
        if (!in_array($mime, ['image/jpeg', 'image/png'], true) || $size === false
            || $size['mime'] !== $mime || $size[0] < 1 || $size[1] < 1
            || max($size[0], $size[1]) > self::MAX_DIMENSION || $size[0] * $size[1] > self::MAX_PIXELS) {
            throw new BillingProblem(422, 'Payment proof must be a supported JPEG or PNG image.');
        }
        if ($mime === 'image/jpeg' && !str_ends_with($bytes, "\xff\xd9")) {
            throw new BillingProblem(422, 'Payment proof JPEG is incomplete.');
        }
        if ($mime === 'image/png' && !str_ends_with($bytes, "\x00\x00\x00\x00IEND\xae\x42\x60\x82")) {
            throw new BillingProblem(422, 'Payment proof PNG is incomplete.');
        }
        $decodeWarning = false;
        set_error_handler(static function () use (&$decodeWarning): bool {
            $decodeWarning = true;
            return true;
        });
        try {
            $image = imagecreatefromstring($bytes);
        } finally {
            restore_error_handler();
        }
        if ($decodeWarning || $image === false || imagesx($image) !== $size[0] || imagesy($image) !== $size[1]) {
            throw new BillingProblem(422, 'Payment proof could not be decoded.');
        }
        ob_start();
        try {
            if ($mime === 'image/png') {
                imagesavealpha($image, true);
                $ok = imagepng($image);
            } else {
                $ok = imagejpeg($image, null, 90);
            }
            $clean = ob_get_contents();
        } finally {
            ob_end_clean();
        }
        if (!$ok || !is_string($clean) || $clean === '' || strlen($clean) > 8 * 1024 * 1024) {
            throw new BillingProblem(422, 'Payment proof could not be re-encoded safely.');
        }
        return ['bytes' => $clean, 'mime' => $mime];
    }

    public function put(string $bytes): string
    {
        $key = bin2hex(random_bytes(32));
        $path = $this->path($key);
        $oldUmask = umask(0077);
        try {
            $handle = @fopen($path, 'xb');
        } finally {
            umask($oldUmask);
        }
        if ($handle === false) throw new BillingProblem(503, 'Payment proof could not be stored.');
        try {
            $saved = fwrite($handle, $bytes) === strlen($bytes) && fflush($handle) && fsync($handle);
        } finally {
            fclose($handle);
        }
        if (!$saved) {
            $this->discard($key);
            throw new BillingProblem(503, 'Payment proof could not be stored.');
        }
        return $key;
    }

    public function read(string $key, string $expectedHash, int $size): string
    {
        $path = $this->path($key);
        if ($size < 1 || $size > 8 * 1024 * 1024 || is_link($path) || !is_file($path)) {
            throw new BillingProblem(404, 'Payment proof is unavailable.');
        }
        $bytes = @file_get_contents($path, false, null, 0, $size + 1);
        if ($bytes === false || strlen($bytes) !== $size || !hash_equals($expectedHash, hash('sha256', $bytes, true))) {
            throw new BillingProblem(404, 'Payment proof is unavailable.');
        }
        return $bytes;
    }

    public function discard(string $key): void
    {
        $path = $this->path($key);
        if (is_file($path) && !is_link($path) && !@unlink($path)) {
            error_log('EchoTrace billing: unable to remove an unreferenced proof.');
        }
    }

    private function path(string $key): string
    {
        if (preg_match('/\A[a-f0-9]{64}\z/', $key) !== 1) {
            throw new BillingProblem(404, 'Payment proof is unavailable.');
        }
        return $this->root . DIRECTORY_SEPARATOR . $key;
    }
}
