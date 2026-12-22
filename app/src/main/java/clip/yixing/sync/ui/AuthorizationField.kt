package clip.yixing.sync.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicSecureTextField
import androidx.compose.foundation.text.BasicText
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import top.yukonga.miuix.kmp.theme.MiuixTheme

@Composable
internal fun AuthorizationField(state: TextFieldState) {
    val colors = MiuixTheme.colorScheme
    BasicText("服务器授权码（已授权可留空）", style = MiuixTheme.textStyles.body1.copy(color = colors.onSurface))
    BasicSecureTextField(
        state = state,
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp)
            .background(colors.onSurface.copy(alpha = 0.06f), RoundedCornerShape(12.dp))
            .padding(16.dp),
        textStyle = MiuixTheme.textStyles.body1.copy(color = colors.onSurface)
    )
}
